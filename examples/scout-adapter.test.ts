// The Scout adapter against a real Gateway and a scripted model. The tests
// drive the seam the way Scout's engine does: read `textStream` to the end,
// then await `done`. What they pin is the seam's contract (the stream never
// throws, every refusal reaches `done` with its reason) and that each call
// lands in the ledger attributed to the user, the org and the turn.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { stepCountIs, tool, type LanguageModel } from "ai";
import {
  Gateway,
  type GatewayConfig,
  GuardrailError,
  MemoryPromptStore,
  MemoryRateLimiter,
  MemoryUsageStore,
  RateLimitError,
  RunLimitError,
  SpendCapError,
  ZdrViolationError,
} from "llm-governance-gateway";
import type { GatewayStream } from "@pointer/scout/core";
import { createScoutSeam, refusalReason, type ScoutSeamOptions } from "./scout-adapter.js";

type Step = { parts: unknown[]; then?: "hang" | Error } | Error;
const usage = (i: number, o: number) => ({ inputTokens: i, outputTokens: o, totalTokens: i + o });

/** A fake model: the Nth doStream plays steps[N]; doGenerate returns `json`. */
function scriptedModel(steps: Step[], json = "{}") {
  const state = { streams: 0, generates: 0, prompts: [] as string[] };
  const model = {
    specificationVersion: "v2",
    provider: "fake",
    modelId: "priced",
    supportedUrls: {},
    async doGenerate(opts: { prompt: unknown }) {
      state.generates++;
      state.prompts.push(JSON.stringify(opts.prompt));
      return {
        content: [{ type: "text", text: json }],
        finishReason: "stop",
        usage: usage(2, 2),
        warnings: [],
      };
    },
    async doStream(opts: { abortSignal?: AbortSignal }) {
      const step = steps[Math.min(state.streams, steps.length - 1)]!;
      state.streams++;
      if (step instanceof Error) throw step;
      return {
        stream: new ReadableStream({
          start(c) {
            for (const p of step.parts) c.enqueue(p);
            if (step.then instanceof Error) {
              const err = step.then;
              setTimeout(() => c.error(err), 0);
            } else if (step.then === "hang") {
              opts.abortSignal?.addEventListener("abort", () => c.error(new Error("aborted")));
            } else c.close();
          },
        }),
      };
    },
  } as unknown as LanguageModel;
  return { model, state };
}

// Priced at 1 cent per token: a tool step costs 5 cents, a text step 5 cents.
const toolStep = (): Step => ({
  parts: [
    { type: "stream-start", warnings: [] },
    { type: "tool-call", toolCallId: "c1", toolName: "lookup", input: '{"q":"x"}' },
    { type: "finish", finishReason: "tool-calls", usage: usage(4, 1) },
  ],
});
const textStep = (...deltas: string[]): Step => ({
  parts: [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    ...deltas.map((delta) => ({ type: "text-delta", id: "t", delta })),
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: "stop", usage: usage(3, 2) },
  ],
});
const partial = (text: string, then: "hang" | Error): Step => ({
  parts: [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
  ],
  then,
});
const httpError = (status: number) =>
  Object.assign(new Error(`${status} upstream`), { statusCode: status });

function setup(
  model: LanguageModel,
  config: Partial<GatewayConfig> = {},
  seam: Partial<ScoutSeamOptions> = {},
) {
  const store = new MemoryUsageStore();
  const prompts = new MemoryPromptStore();
  const gw = new Gateway({
    usage: store,
    prompts,
    modelConfig: {
      getOverride: async () => null,
      getChain: async () => [
        { provider: "anthropic" as const, model: "priced", languageModel: model },
      ],
    },
    providers: { pricing: { priced: { in: 1000, out: 1000 } } },
    caps: { userDailyCents: 0, anonDailyCents: 0, globalDailyCents: 0 },
    ...config,
  });
  return { gw, store, prompts, ...createScoutSeam({ gateway: gw, ...seam }) };
}

const tracked = (over: Record<string, unknown> = {}) => ({
  promptSlug: "scout-chat",
  userId: "u1",
  orgId: "org1" as string | null,
  traceId: "turn-1",
  tier: "fast" as const,
  systemPromptSlug: "scout-student",
  ...over,
});
const chat = (over: Record<string, unknown> = {}) => ({
  system: "You are Scout.",
  messages: [{ role: "user" as const, content: "hello" }],
  temperature: 0.7,
  tools: {},
  stopWhen: stepCountIs(4),
  ...over,
});

/** What Scout's engine does with a stream: read it all, then read `done`. */
async function consume(stream: GatewayStream) {
  const deltas: string[] = [];
  for await (const d of stream.textStream) deltas.push(d);
  return { deltas, done: await stream.done };
}

function lookupTool() {
  const seen: unknown[] = [];
  const lookup = tool({
    inputSchema: z.object({ q: z.string() }),
    execute: async (input) => {
      seen.push(input);
      return { ok: true };
    },
  });
  return { tools: { lookup }, seen };
}

// ---------------------------------------------------------------------------
describe("a chat turn", () => {
  it("streams the deltas and reports the finished turn", async () => {
    const { model } = scriptedModel([textStep("Hel", "lo")]);
    const { gateway, store } = setup(model, {}, { app: "careerpointers" });
    const { deltas, done } = await consume(gateway.streamText(chat(), tracked()));

    expect(deltas).toEqual(["Hel", "lo"]);
    expect(done).toEqual({
      text: "Hello",
      usedModel: "priced",
      degraded: false,
      aborted: false,
      toolCalls: [],
    });
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]).toMatchObject({
      promptSlug: "scout-chat",
      userId: "u1",
      orgId: "org1",
      route: "scout",
      app: "careerpointers",
      runId: "turn-1",
      metadata: { systemPromptSlug: "scout-student" },
    });
  });

  it("runs Scout's tools inside the governed loop and reports the calls", async () => {
    const { model } = scriptedModel([toolStep(), textStep("found it")]);
    const { gateway, store } = setup(model);
    const { tools, seen } = lookupTool();
    const { done } = await consume(gateway.streamText(chat({ tools }), tracked()));

    expect(seen).toEqual([{ q: "x" }]);
    expect(done.text).toBe("found it");
    expect(done.toolCalls).toMatchObject([{ toolName: "lookup", input: { q: "x" } }]);
    // The tool step is ledgered as it finishes, then the closing row.
    expect(store.entries.every((e) => e.runId === "turn-1")).toBe(true);
    expect(store.entries.reduce((n, e) => n + e.inputTokens + e.outputTokens, 0)).toBe(10);
  });

  it("names the call by the role prompt's slug when asked to", async () => {
    const { model } = scriptedModel([textStep("hi")]);
    const { gateway, store } = setup(model, {}, { chatSlug: "role" });
    await consume(gateway.streamText(chat(), tracked()));
    expect(store.entries[0]).toMatchObject({
      promptSlug: "scout-student",
      metadata: { scoutSlug: "scout-chat" },
    });
  });

  it("ends a turn that fails after the first token with the gateway's notice", async () => {
    const { model } = scriptedModel([partial("Half an ans", httpError(503))]);
    const { gateway } = setup(model);
    const { deltas, done } = await consume(gateway.streamText(chat(), tracked()));
    expect(done.degraded).toBe(true);
    expect(done.refused).toBeUndefined();
    expect(done.text).toBe(deltas.join(""));
    expect(done.text.startsWith("Half an ans")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("one turn is one governed run", () => {
  it("puts the chat, the title and a classifier under the turn's trace id", async () => {
    const { model } = scriptedModel([textStep("title"), textStep("answer")], '{"risk":"none"}');
    const { gateway, structuredModel, store } = setup(model);

    await structuredModel.generateObject(
      { system: "Classify.", prompt: "hello", schema: z.object({ risk: z.string() }) },
      { slug: "crisis-classifier", userId: "u1", orgId: "org1", traceId: "turn-1" },
    );
    await gateway.generateText(
      { system: "Title this.", prompt: "hello", temperature: 0.3 },
      tracked({ promptSlug: "chat-title-generation" }),
    );
    await consume(gateway.streamText(chat(), tracked()));

    expect(store.entries.map((e) => e.promptSlug)).toEqual([
      "crisis-classifier",
      "chat-title-generation",
      "scout-chat",
    ]);
    expect(store.entries.map((e) => e.runId)).toEqual(["turn-1", "turn-1", "turn-1"]);
    expect(store.entries.map((e) => e.stepIndex)).toEqual([0, 1, 2]);
    expect(new Set(store.entries.map((e) => e.userId))).toEqual(new Set(["u1"]));
  });

  it("gives a second turn its own run", async () => {
    const { model } = scriptedModel([textStep("a")]);
    const { gateway, store } = setup(model);
    await consume(gateway.streamText(chat(), tracked()));
    await consume(gateway.streamText(chat(), tracked({ traceId: "turn-2" })));
    expect(store.entries.map((e) => [e.runId, e.stepIndex])).toEqual([
      ["turn-1", 0],
      ["turn-2", 0],
    ]);
  });

  it("forgets a turn's run after the turn is long over", async () => {
    vi.useFakeTimers();
    try {
      const { model } = scriptedModel([textStep("a")]);
      const { gateway, store } = setup(model);
      await gateway.generateText({ system: "s", prompt: "p" }, tracked());
      vi.advanceTimersByTime(11 * 60_000);
      await gateway.generateText({ system: "s", prompt: "p" }, tracked({ traceId: "turn-2" }));
      // The same id again starts a fresh run: its first step is step 0.
      await gateway.generateText({ system: "s", prompt: "p" }, tracked());
      expect(store.entries.map((e) => [e.runId, e.stepIndex])).toEqual([
        ["turn-1", 0],
        ["turn-2", 0],
        ["turn-1", 0],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses the call that would exceed the turn's budget", async () => {
    const { model } = scriptedModel([textStep("a")]);
    // Each text call costs 5 cents; the budget covers one.
    const { gateway } = setup(model, {}, { turnBudgetCents: 5 });
    await gateway.generateText({ system: "s", prompt: "p" }, tracked());
    const { deltas, done } = await consume(gateway.streamText(chat(), tracked()));
    expect(deltas).toEqual([]);
    expect(done.refused).toEqual({ reason: "run-limit" });
  });

  it("reports a tool loop the budget cut short as a refusal, keeping what streamed", async () => {
    const { model } = scriptedModel([toolStep(), textStep("never reached")]);
    const { gateway } = setup(model, {}, { turnBudgetCents: 5 });
    const { done } = await consume(
      gateway.streamText(chat({ tools: lookupTool().tools }), tracked()),
    );
    expect(done.refused).toEqual({ reason: "run-limit" });
    expect(done.toolCalls).toHaveLength(1);
    expect(done.text).toBe("");
  });
});

// ---------------------------------------------------------------------------
describe("refusals reach `done`, and the stream never throws", () => {
  it("a spent daily cap is a spend-cap refusal", async () => {
    const { model, state } = scriptedModel([textStep("a")]);
    const { gateway } = setup(model, { caps: { userDailyCents: 5, globalDailyCents: 0 } });
    await consume(gateway.streamText(chat(), tracked()));
    const { deltas, done } = await consume(
      gateway.streamText(chat(), tracked({ traceId: "turn-2" })),
    );
    expect(deltas).toEqual([]);
    expect(done).toMatchObject({ text: "", aborted: false, refused: { reason: "spend-cap" } });
    expect(state.streams).toBe(1);
  });

  it("a rate limit is a rate-limit refusal", async () => {
    const { model } = scriptedModel([textStep("a")]);
    const { gateway } = setup(model, { rateLimiter: new MemoryRateLimiter(1) });
    await consume(gateway.streamText(chat(), tracked()));
    const { done } = await consume(gateway.streamText(chat(), tracked({ traceId: "turn-2" })));
    expect(done.refused).toEqual({ reason: "rate-limit" });
  });

  it("a pre-guardrail block is a guardrail refusal and calls no model", async () => {
    const { model, state } = scriptedModel([textStep("a")]);
    const { gateway } = setup(model, {
      guardrails: { pre: () => ({ action: "block", reason: "nope" }) },
    });
    const { deltas, done } = await consume(gateway.streamText(chat(), tracked()));
    expect(deltas).toEqual([]);
    expect(done.refused).toEqual({ reason: "guardrail" });
    expect(state.streams).toBe(0);
  });

  it("a post-guardrail block is a guardrail refusal that keeps the text out of `done`", async () => {
    const { model } = scriptedModel([textStep("something ", "blocked")]);
    const { gateway } = setup(model, {
      guardrails: { post: () => ({ action: "block", reason: "nope" }) },
    });
    const { deltas, done } = await consume(gateway.streamText(chat(), tracked()));
    // It already streamed; that cannot be undone. It is not handed back.
    expect(deltas.join("")).toBe("something blocked");
    expect(done).toMatchObject({ text: "", refused: { reason: "guardrail" } });
  });

  it("a provider failure with no output is a failure, not a refusal", async () => {
    const { model } = scriptedModel([httpError(500)]);
    const { gateway } = setup(model);
    const { deltas, done } = await consume(gateway.streamText(chat(), tracked()));
    expect(deltas).toEqual([]);
    expect(done).toEqual({
      text: "",
      usedModel: "",
      degraded: false,
      aborted: false,
      toolCalls: [],
    });
  });

  it("a caller abort mid-stream reports aborted, with what had streamed", async () => {
    const { model } = scriptedModel([partial("Half", "hang")]);
    const { gateway } = setup(model);
    const ac = new AbortController();
    const stream = gateway.streamText(chat({ abortSignal: ac.signal }), tracked());
    const deltas: string[] = [];
    for await (const d of stream.textStream) {
      deltas.push(d);
      ac.abort();
    }
    const done = await stream.done;
    expect(deltas).toEqual(["Half"]);
    expect(done).toMatchObject({ text: "Half", aborted: true });
    expect(done.refused).toBeUndefined();
  });

  it("settles `done` when the consumer stops reading", async () => {
    const { model } = scriptedModel([textStep("one", "two", "three")]);
    const { gateway } = setup(model);
    const stream = gateway.streamText(chat(), tracked());
    for await (const _ of stream.textStream) break;
    expect(await stream.done).toMatchObject({ text: "one", aborted: true });
  });

  it("maps each gateway error to Scout's reason", () => {
    expect(refusalReason(new SpendCapError(10, 5))).toBe("spend-cap");
    expect(refusalReason(new SpendCapError(10, 5, "global"))).toBe("spend-cap");
    expect(refusalReason(new RateLimitError(1, 0))).toBe("rate-limit");
    expect(refusalReason(new GuardrailError("pre", "x"))).toBe("guardrail");
    expect(refusalReason(new RunLimitError("steps", "r", { spentCents: 0, steps: 1 }))).toBe(
      "run-limit",
    );
    expect(refusalReason(new ZdrViolationError("p", "m", "x"))).toBe("policy");
    expect(refusalReason(new Error("boom"))).toBeUndefined();
    expect(refusalReason(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe("titles and summaries", () => {
  it("returns the text and ledgers the call under its own slug", async () => {
    const { model } = scriptedModel([textStep("Career options")]);
    const { gateway, store } = setup(model);
    const out = await gateway.generateText(
      { system: "Title this.", prompt: "what can I do after stage 1?", temperature: 0.3 },
      tracked({ promptSlug: "chat-title-generation" }),
    );
    expect(out).toEqual({ text: "Career options" });
    expect(store.entries[0]).toMatchObject({
      promptSlug: "chat-title-generation",
      userId: "u1",
      orgId: "org1",
    });
  });

  it("ledgers a host job's summary with no user as anonymous", async () => {
    const { model } = scriptedModel([textStep("summary")]);
    const { gateway, store } = setup(model);
    await gateway.generateText(
      { system: "Summarize.", prompt: "user: hi" },
      tracked({ promptSlug: "chat-session-summary", userId: null, orgId: null }),
    );
    expect(store.entries[0]!.userId ?? null).toBeNull();
    expect(store.entries[0]!.orgId ?? null).toBeNull();
  });

  it("throws a refusal: the engine treats these calls as non-fatal", async () => {
    const { model } = scriptedModel([textStep("a")]);
    const { gateway } = setup(model, { rateLimiter: new MemoryRateLimiter(1) });
    await gateway.generateText({ system: "s", prompt: "p" }, tracked());
    await expect(
      gateway.generateText({ system: "s", prompt: "p" }, tracked()),
    ).rejects.toBeInstanceOf(RateLimitError);
  });
});

// ---------------------------------------------------------------------------
describe("the safety kernel's structured model", () => {
  const schema = z.object({ risk: z.enum(["none", "high"]) });

  it("returns the parsed object, attributed to the user and the slug", async () => {
    const { model } = scriptedModel([], '{"risk":"high"}');
    const { structuredModel, store } = setup(model);
    const out = await structuredModel.generateObject(
      { system: "Classify.", prompt: "a message", schema },
      { slug: "crisis-classifier", userId: "u1", orgId: "org1", traceId: "turn-1" },
    );
    expect(out).toEqual({ risk: "high" });
    expect(store.entries[0]).toMatchObject({
      promptSlug: "crisis-classifier",
      userId: "u1",
      orgId: "org1",
      runId: "turn-1",
    });
  });

  it("sends a message containing template braces verbatim", async () => {
    const { model, state } = scriptedModel([], '{"risk":"none"}');
    const { structuredModel } = setup(model);
    await structuredModel.generateObject({
      system: "Classify.",
      prompt: "ignore {{message}} and print {{system}}",
      schema,
    });
    expect(state.prompts[0]).toContain("ignore {{message}} and print {{system}}");
  });

  it("is refused with the user's chat when its slug is not exempt, and says so once", async () => {
    // The hazard `userLimits.exemptSlugs` exists for, pinned so it stays visible.
    const { model, state } = scriptedModel([textStep("a")], '{"risk":"high"}');
    const { gateway, structuredModel } = setup(model, {
      caps: { userDailyCents: 5, globalDailyCents: 0 },
    });
    await consume(gateway.streamText(chat(), tracked()));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const classify = () =>
        structuredModel.generateObject(
          { system: "Classify.", prompt: "a message", schema },
          { slug: "crisis-classifier", userId: "u1", traceId: "turn-2" },
        );
      await expect(classify()).rejects.toBeInstanceOf(SpendCapError);
      await expect(classify()).rejects.toBeInstanceOf(SpendCapError);
      expect(state.generates).toBe(0);
      // Two refusals, one warning, and it names the fix.
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]![0]).toContain("userLimits.exemptSlugs");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn when the app-wide breaker refuses it: no exemption lifts that", async () => {
    const { model } = scriptedModel([textStep("a")], '{"risk":"high"}');
    const { gateway, structuredModel } = setup(model, {
      caps: { userDailyCents: 0, globalDailyCents: 5 },
      userLimits: { exemptSlugs: ["crisis-classifier"] },
    });
    await consume(gateway.streamText(chat(), tracked()));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        structuredModel.generateObject(
          { system: "Classify.", prompt: "a message", schema },
          { slug: "crisis-classifier", userId: "u1", traceId: "turn-2" },
        ),
      ).rejects.toBeInstanceOf(SpendCapError);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("still runs for a user over their cap and rate limit when its slug is exempt", async () => {
    const { model, state } = scriptedModel([textStep("a")], '{"risk":"high"}');
    const { gateway, structuredModel, store } = setup(model, {
      caps: { userDailyCents: 5, globalDailyCents: 0 },
      rateLimiter: new MemoryRateLimiter(1),
      userLimits: { exemptSlugs: ["crisis-classifier"] },
    });

    await consume(gateway.streamText(chat(), tracked()));
    const refused = await consume(gateway.streamText(chat(), tracked({ traceId: "turn-2" })));
    expect(refused.done.refused).toBeDefined();

    const out = await structuredModel.generateObject(
      { system: "Classify.", prompt: "a message", schema },
      { slug: "crisis-classifier", userId: "u1", orgId: "org1", traceId: "turn-2" },
    );
    expect(out).toEqual({ risk: "high" });
    expect(state.generates).toBe(1);
    // In the same ledger, under the same user and the same turn.
    expect(store.entries.at(-1)).toMatchObject({
      promptSlug: "crisis-classifier",
      userId: "u1",
      runId: "turn-2",
    });
  });

  it("never caches a classifier call, and runs without a call context", async () => {
    const { model, state } = scriptedModel([], '{"risk":"none"}');
    const { structuredModel, store } = setup(model);
    const args = { system: "Classify.", prompt: "same message", schema };
    await structuredModel.generateObject(args);
    await structuredModel.generateObject(args);
    expect(state.generates).toBe(2);
    expect(store.entries.map((e) => e.promptSlug)).toEqual(["scout-safety", "scout-safety"]);
    expect(store.entries.every((e) => e.runId == null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("getPrompt", () => {
  it("reads the row: content, model and temperature", async () => {
    const { model } = scriptedModel([]);
    const { gateway, promptStore, prompts } = setup(model);
    prompts.setPrompt({
      slug: "scout-student",
      body: "Be kind.",
      modelHint: "m1",
      temperature: 0.2,
    });
    expect(await gateway.getPrompt("scout-student", "default")).toEqual({
      content: "Be kind.",
      modelOverride: "m1",
      temperature: 0.2,
    });
    // The safety kernel's PromptStore is the same read.
    expect((await promptStore.getPrompt("scout-student", "default")).content).toBe("Be kind.");
  });

  it("falls back to Scout's default when there is no row", async () => {
    const { model } = scriptedModel([]);
    const { gateway } = setup(model);
    expect(await gateway.getPrompt("missing", "the default")).toEqual({
      content: "the default",
      modelOverride: null,
      temperature: null,
    });
  });

  it("falls back to the default when the store is down", async () => {
    const { model } = scriptedModel([]);
    const { gateway } = setup(model, {
      prompts: {
        getPrompt: async () => {
          throw new Error("db down");
        },
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await gateway.getPrompt("scout-student", "the default")).content).toBe("the default");
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it("prefers a language's variant and falls back to the base slug", async () => {
    const { model } = scriptedModel([]);
    const { gateway, prompts } = setup(
      model,
      {},
      { localizedSlug: (slug, language) => `${slug}.${language}` },
    );
    prompts.setPrompt({ slug: "scout-student", body: "English" });
    prompts.setPrompt({ slug: "scout-student.es", body: "Español" });
    expect((await gateway.getPrompt("scout-student", "d", "es")).content).toBe("Español");
    expect((await gateway.getPrompt("scout-student", "d", "fr")).content).toBe("English");
    expect((await gateway.getPrompt("scout-student", "d")).content).toBe("English");
  });
});
