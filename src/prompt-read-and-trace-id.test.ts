// Two small things a caller with its own request plumbing needs:
//
//   gateway.getPrompt(slug)   the prompt a call to the slug would be given,
//                             for a caller that assembles its own system
//                             prompt (streamText, generateText)
//   opts.traceId              the caller's own id on the call's ledger rows

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Gateway } from "./gateway.js";
import { MemoryPromptStore, MemoryUsageStore } from "./adapters/memory.js";
import type { PromptStore, StoredPrompt } from "./types.js";

const DEFAULTS = [
  {
    slug: "tutor",
    body: "You tutor {{subject}}.",
    variables: ["subject"],
    modelHint: "anthropic:m1",
  },
];

function gateway(prompts: PromptStore = new MemoryPromptStore(), orgId?: string) {
  const usage = new MemoryUsageStore();
  const gw = new Gateway({ usage, prompts, promptDefaults: DEFAULTS, mock: true, orgId });
  return { gw, usage, prompts };
}

describe("gateway.getPrompt", () => {
  it("returns the stored row, which wins over the code default", async () => {
    const prompts = new MemoryPromptStore();
    prompts.setPrompt({
      slug: "tutor",
      body: "EDITED: you tutor {{subject}}.",
      temperature: 0.2,
      modelHint: "openai:m2",
    });
    const { gw } = gateway(prompts);

    expect(await gw.getPrompt("tutor")).toMatchObject({
      body: "EDITED: you tutor {{subject}}.",
      temperature: 0.2,
      modelHint: "openai:m2",
    });
  });

  it("returns the code default when there is no row, and seeds the row", async () => {
    const { gw, prompts } = gateway();
    expect(await gw.getPrompt("tutor")).toMatchObject({
      body: "You tutor {{subject}}.",
      modelHint: "anthropic:m1",
    });
    expect(await prompts.getPrompt("tutor")).toMatchObject({ body: "You tutor {{subject}}." });
  });

  it("returns a row for a slug the code has no default for", async () => {
    const prompts = new MemoryPromptStore();
    prompts.setPrompt({ slug: "store-only", body: "From the store." });
    const { gw } = gateway(prompts);
    expect(await gw.getPrompt("store-only")).toMatchObject({ body: "From the store." });
  });

  it("returns undefined for a slug unknown to the store and the code", async () => {
    const { gw } = gateway();
    expect(await gw.getPrompt("nobody-wrote-this")).toBeUndefined();
  });

  it("applies the same placeholder check a governed call does", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const prompts = new MemoryPromptStore();
    // An edit that dropped {{subject}}: a governed call would use the default body.
    prompts.setPrompt({ slug: "tutor", body: "You tutor.", temperature: 0.9 });
    const { gw } = gateway(prompts);

    const got = await gw.getPrompt("tutor");
    expect(got).toMatchObject({ body: "You tutor {{subject}}.", temperature: 0.9 });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("falls back to the code default when the store is down, and throws when there is none", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const down: PromptStore = {
      async getPrompt() {
        throw new Error("connection refused");
      },
    };
    const { gw } = gateway(down);

    expect(await gw.getPrompt("tutor")).toMatchObject({ body: "You tutor {{subject}}." });
    await expect(gw.getPrompt("store-only")).rejects.toThrow("connection refused");
    warn.mockRestore();
  });

  it("reads the org's row: the call's orgId, else the gateway's", async () => {
    const rows = new Map<string, StoredPrompt>([
      ["acme|tutor", { slug: "tutor", body: "ACME tutors {{subject}}." }],
      ["tutor", { slug: "tutor", body: "Shared: tutor {{subject}}." }],
    ]);
    const byOrg: PromptStore = {
      async getPrompt(slug, orgId) {
        return rows.get(`${orgId}|${slug}`) ?? rows.get(slug);
      },
    };

    const unscoped = gateway(byOrg).gw;
    expect((await unscoped.getPrompt("tutor"))!.body).toBe("Shared: tutor {{subject}}.");
    expect((await unscoped.getPrompt("tutor", { orgId: "acme" }))!.body).toBe(
      "ACME tutors {{subject}}.",
    );
    const acme = gateway(byOrg, "acme").gw;
    expect((await acme.getPrompt("tutor"))!.body).toBe("ACME tutors {{subject}}.");
  });

  it("writes nothing to the ledger", async () => {
    const { gw, usage } = gateway();
    await gw.getPrompt("tutor");
    expect(usage.entries).toHaveLength(0);
  });
});

describe("a caller-supplied trace id", () => {
  const Out = z.object({ answer: z.string() });
  const structured = {
    slug: "q",
    schema: Out,
    input: null,
    variables: () => ({}),
    promptBody: "Q",
    cache: false as const,
  };
  const turn = { slug: "q", messages: [{ role: "user" as const, content: "hi" }] };

  function mock(responder: () => unknown) {
    const usage = new MemoryUsageStore();
    const gw = new Gateway({ usage, mock: true });
    gw.registerMockResponder("q", responder);
    return { gw, usage };
  }

  it("is returned and written to the row, on every call kind", async () => {
    const { gw, usage } = mock(() => ({ answer: "ok" }));
    expect((await gw.runStructured({ ...structured, traceId: "req-1" })).traceId).toBe("req-1");
    const s = await gw.streamStructured({ ...structured, traceId: "req-2" });
    await s.object;
    expect(s.traceId).toBe("req-2");

    const text = mock(() => "ok");
    expect((await text.gw.runText({ ...structured, traceId: "req-3" } as never)).traceId).toBe(
      "req-3",
    );
    expect((await text.gw.generateText({ ...turn, traceId: "req-4" })).traceId).toBe("req-4");
    const stream = await text.gw.streamText({ ...turn, traceId: "req-5" });
    await stream.result;
    expect(stream.traceId).toBe("req-5");
    expect((await text.gw.embed(["hello"], { traceId: "req-6" })).traceId).toBe("req-6");

    expect(usage.entries.map((r) => r.traceId)).toEqual(["req-1", "req-2"]);
    expect(text.usage.entries.map((r) => r.traceId)).toEqual(["req-3", "req-4", "req-5", "req-6"]);
  });

  it("is generated when the caller gives none", async () => {
    const { gw, usage } = mock(() => ({ answer: "ok" }));
    const out = await gw.runStructured(structured);
    expect(out.traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(usage.entries[0]!.traceId).toBe(out.traceId);
  });

  it("does not stand in for a run: two calls may share one, and neither gets a runId", async () => {
    const { gw, usage } = mock(() => ({ answer: "ok" }));
    await gw.runStructured({ ...structured, traceId: "req-1" });
    await gw.runStructured({ ...structured, traceId: "req-1" });
    expect(usage.entries.map((r) => [r.traceId, r.runId ?? null])).toEqual([
      ["req-1", null],
      ["req-1", null],
    ]);
  });

  it("is refused when empty, blank or over 200 characters, before anything is ledgered", async () => {
    const { gw, usage } = mock(() => ({ answer: "ok" }));
    for (const bad of ["", "   ", "x".repeat(201)]) {
      await expect(gw.runStructured({ ...structured, traceId: bad })).rejects.toThrow(/traceId/);
      await expect(gw.embed(["hello"], { traceId: bad })).rejects.toThrow(/traceId/);
    }
    await expect(
      gw.runStructured({ ...structured, traceId: "x".repeat(200) }),
    ).resolves.toBeDefined();
    expect(usage.entries).toHaveLength(1);
  });
});
