// `userLimits.exemptSlugs`: calls a per-identity limit must never refuse.
//
// The case this exists for: a crisis classifier that runs on a user's message
// has to run for the user who has just hit their daily cap. Before this, the
// cap that refused the chat refused the classifier too, and a caller that
// fails open on a refusal lost the check without noticing.
//
// The tests assert both sides of every limit: the non-exempt slug IS refused
// under the same conditions, so an exemption test cannot pass against a build
// where the limit is simply off.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Gateway } from "./gateway.js";
import { RateLimitError, RunLimitError, SpendCapError } from "./errors.js";
import { MemoryUsageStore } from "./adapters/memory.js";
import { MemoryBatchJobStore, type BatchClient } from "./batch.js";
import { renderPolicyMarkdown } from "./policy.js";
import type { GatewayConfig, RateLimiter, UsageEntry } from "./types.js";

const Verdict = z.object({ crisis: z.boolean() });

const call = (slug: string) => ({
  slug,
  schema: Verdict,
  input: { message: "hello" },
  variables: (i: { message: string }) => ({ message: i.message }),
  promptBody: "{{message}}",
  cache: false as const,
});

/** Counts every identifier it is asked about, and refuses past `max`. */
function countingLimiter(max: number) {
  const seen: string[] = [];
  const limiter: RateLimiter = {
    async limit(identifier) {
      seen.push(identifier);
      const used = seen.filter((s) => s === identifier).length;
      return { success: used <= max, limit: max, remaining: Math.max(0, max - used) };
    },
  };
  return { limiter, seen };
}

async function seedSpend(usage: MemoryUsageStore, cents: number, who: Partial<UsageEntry>) {
  await usage.logUsage({
    userId: null,
    provider: "x",
    model: "m",
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostCents: cents,
    cacheHit: false,
    traceId: "seed",
    createdAt: new Date(),
    ...who,
  } satisfies UsageEntry);
}

function gateway(over: Partial<GatewayConfig> = {}) {
  const usage = new MemoryUsageStore();
  const gw = new Gateway({
    usage,
    mock: true,
    caps: { userDailyCents: 200, anonDailyCents: 100, globalDailyCents: 0 },
    userLimits: { exemptSlugs: ["crisis-classifier"] },
    ...over,
  });
  gw.registerMockResponder("crisis-classifier", () => ({ crisis: false }));
  gw.registerMockResponder("chat", () => ({ crisis: false }));
  return { gw, usage };
}

describe("a user over their daily cap", () => {
  it("is refused on an ordinary slug and served on an exempt one", async () => {
    const { gw, usage } = gateway();
    await seedSpend(usage, 300, { userId: "u1" });

    await expect(gw.runStructured({ ...call("chat"), userId: "u1" })).rejects.toThrow(
      SpendCapError,
    );
    const out = await gw.runStructured({ ...call("crisis-classifier"), userId: "u1" });

    expect(out.object).toEqual({ crisis: false });
    // The one cap event is the chat's; the exempt call was never evaluated.
    expect(usage.capEvents).toHaveLength(1);
    // The exempt call is ledgered under the user like any other.
    const row = usage.entries.at(-1)!;
    expect(row).toMatchObject({ promptSlug: "crisis-classifier", userId: "u1" });
  });

  it("the same holds for an anonymous caller over the anonymous cap", async () => {
    const { gw, usage } = gateway();
    await seedSpend(usage, 150, { userId: null });

    await expect(gw.runStructured(call("chat"))).rejects.toThrow(SpendCapError);
    await expect(gw.runStructured(call("crisis-classifier"))).resolves.toMatchObject({
      object: { crisis: false },
    });
  });

  it("a cap set per user by the usage store is skipped too", async () => {
    const { gw, usage } = gateway();
    usage.userCaps.set("u1", 10);
    await seedSpend(usage, 50, { userId: "u1" });

    await expect(gw.runStructured({ ...call("chat"), userId: "u1" })).rejects.toThrow(
      SpendCapError,
    );
    await expect(
      gw.runStructured({ ...call("crisis-classifier"), userId: "u1" }),
    ).resolves.toBeDefined();
  });

  it("is exempt on every method that takes a slug", async () => {
    const { gw, usage } = gateway();
    gw.registerMockResponder("crisis-classifier", () => "ok");
    await seedSpend(usage, 300, { userId: "u1" });
    const who = { userId: "u1" };
    const text = {
      slug: "crisis-classifier",
      messages: [{ role: "user" as const, content: "hi" }],
    };

    await expect(gw.generateText({ ...text, ...who })).resolves.toMatchObject({ text: "ok" });
    const stream = await gw.streamText({ ...text, ...who });
    await expect(stream.result).resolves.toMatchObject({ text: "ok" });
    await expect(
      gw.runText({ ...call("crisis-classifier"), schema: undefined, ...who } as never),
    ).resolves.toMatchObject({ text: "ok" });

    // And refused on each for a slug that is not exempt.
    gw.registerMockResponder("chat", () => "ok");
    const chat = { slug: "chat", messages: [{ role: "user" as const, content: "hi" }] };
    await expect(gw.generateText({ ...chat, ...who })).rejects.toThrow(SpendCapError);
    await expect(gw.streamText({ ...chat, ...who })).rejects.toThrow(SpendCapError);
  });
});

describe("the rate limiter", () => {
  it("is not asked about an exempt call, so the call is neither refused nor counted", async () => {
    const { limiter, seen } = countingLimiter(1);
    const { gw } = gateway({ rateLimiter: limiter });

    // Three exempt calls: none reaches the limiter.
    for (let i = 0; i < 3; i++) {
      await gw.runStructured({ ...call("crisis-classifier"), userId: "u1" });
    }
    expect(seen).toEqual([]);

    // The user's own allowance is untouched: one chat call passes, the second is refused.
    await gw.runStructured({ ...call("chat"), userId: "u1" });
    await expect(gw.runStructured({ ...call("chat"), userId: "u1" })).rejects.toThrow(
      RateLimitError,
    );

    // Still served once the user is rate limited.
    await expect(
      gw.runStructured({ ...call("crisis-classifier"), userId: "u1" }),
    ).resolves.toBeDefined();
    expect(seen).toEqual(["u1", "u1"]);
  });
});

describe("what an exemption does not lift", () => {
  it("the app-wide circuit breaker still refuses an exempt slug", async () => {
    const { gw, usage } = gateway({
      caps: { userDailyCents: 200, anonDailyCents: 100, globalDailyCents: 500 },
    });
    await seedSpend(usage, 600, { userId: "someone-else" });

    const err = await gw
      .runStructured({ ...call("crisis-classifier"), userId: "u1" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SpendCapError);
    expect(err.scope).toBe("global");
  });

  it("the org cap still refuses an exempt slug", async () => {
    const { gw, usage } = gateway({
      caps: { userDailyCents: 0, anonDailyCents: 0, globalDailyCents: 0, orgDailyCents: 100 },
    });
    await seedSpend(usage, 150, { userId: "someone-else", orgId: "acme" });

    await expect(
      gw.runStructured({ ...call("crisis-classifier"), userId: "u1", orgId: "acme" }),
    ).rejects.toThrow(SpendCapError);
  });

  it("a run's step ceiling still refuses an exempt slug", async () => {
    const { gw } = gateway();
    const run = gw.startRun({ maxSteps: 1 });
    await gw.runStructured({ ...call("crisis-classifier"), run });
    await expect(gw.runStructured({ ...call("crisis-classifier"), run })).rejects.toThrow(
      RunLimitError,
    );
  });

  it("a slug that is not listed is not exempt, and with no list nothing is", async () => {
    const { gw, usage } = gateway({ userLimits: undefined });
    await seedSpend(usage, 300, { userId: "u1" });
    await expect(gw.runStructured({ ...call("crisis-classifier"), userId: "u1" })).rejects.toThrow(
      SpendCapError,
    );
  });
});

describe("batch", () => {
  const client: BatchClient = {
    async submit() {
      return { id: "batch_1" };
    },
    async check() {
      return { status: "ended" };
    },
    async *results() {},
  };
  const submit = (gw: Gateway, slug: string) =>
    gw.submitBatch(Verdict, {
      slug,
      model: "claude-haiku-4-5-20251001",
      items: [{ id: "a", variables: { message: "alpha" } }],
      userId: "u1",
    });

  function batchGateway() {
    const usage = new MemoryUsageStore();
    const { limiter, seen } = countingLimiter(0);
    const gw = new Gateway({
      usage,
      promptDefaults: [
        { slug: "crisis-classifier", body: "{{message}}", variables: ["message"] },
        { slug: "extract", body: "{{message}}", variables: ["message"] },
      ],
      providers: { apiKeys: { anthropic: "sk-test" } },
      batch: { client, store: new MemoryBatchJobStore() },
      caps: { userDailyCents: 200, anonDailyCents: 100, globalDailyCents: 0 },
      userLimits: { exemptSlugs: ["crisis-classifier"] },
      rateLimiter: limiter,
    });
    return { gw, usage, seen };
  }

  it("submitBatch skips the rate limiter and the per-user cap for an exempt slug", async () => {
    const { gw, usage, seen } = batchGateway();
    await seedSpend(usage, 300, { userId: "u1" });

    await expect(submit(gw, "extract")).rejects.toThrow(RateLimitError);
    const res = await submit(gw, "crisis-classifier");
    expect(res.submittedCount).toBe(1);
    expect(seen).toEqual(["u1"]); // the refused submit only
  });
});

describe("the policy report", () => {
  it("lists the exempt slugs, as a finding and beside the limits", async () => {
    const { gw } = gateway({ userLimits: { exemptSlugs: ["crisis-classifier", "abuse-check"] } });
    const report = await gw.describePolicy();

    expect(report.userLimitExemptSlugs).toEqual(["abuse-check", "crisis-classifier"]);
    expect(report.findings).toContain(
      "These slugs are exempt from the per-user limits and the rate limiter: abuse-check, crisis-classifier.",
    );
    const md = renderPolicyMarkdown(report);
    expect(md).toContain(
      "Never refused by the per-user or anonymous limit, or by the rate limiter: `abuse-check`, `crisis-classifier`.",
    );
  });

  it("says nothing when no slug is exempt", async () => {
    const { gw } = gateway({ userLimits: undefined });
    const report = await gw.describePolicy();
    expect(report.userLimitExemptSlugs).toEqual([]);
    expect(report.findings.join("\n")).not.toContain("exempt");
    expect(renderPolicyMarkdown(report)).not.toContain("Never refused");
  });
});
