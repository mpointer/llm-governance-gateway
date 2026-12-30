// The built-in tier defaults: which model each provider's `fast` and `power`
// tier resolves to when an adopter configures none.
//
// They are pinned here because changing one moves every adopter who relies
// on the defaults, and because a default with no price row is costed at the
// fallback rate without anyone noticing. That is how a retired model stayed
// the Google power default.

import { describe, expect, it } from "vitest";
import { BUILTIN_PRICING, ProviderRegistry } from "./providers.js";

const DEFAULTS = [
  ["anthropic", "fast", "claude-haiku-4-5-20251001"],
  ["anthropic", "power", "claude-sonnet-4-6"],
  ["google", "fast", "gemini-3.1-flash-lite"],
  ["google", "power", "gemini-3.8-flash"],
  ["openai", "fast", "gpt-6-luna"],
  ["openai", "power", "gpt-6.2-sol"],
] as const;

describe("built-in tier defaults", () => {
  const reg = new ProviderRegistry();

  it.each(DEFAULTS)("%s %s is %s", (provider, tier, model) => {
    expect(reg.tierModel(provider, tier)).toBe(model);
  });

  it.each(DEFAULTS)(
    "%s %s has a built-in price, so it is never costed at the fallback rate",
    (_p, _t, model) => {
      expect(BUILTIN_PRICING[model], `${model} has no price row`).toBeDefined();
      expect(reg.hasPricing(model)).toBe(true);
    },
  );

  it("a provider's fast tier is cheaper than its power tier", () => {
    for (const provider of ["anthropic", "google", "openai"] as const) {
      const fast = BUILTIN_PRICING[reg.tierModel(provider, "fast")!]!;
      const power = BUILTIN_PRICING[reg.tierModel(provider, "power")!]!;
      expect(fast.in, provider).toBeLessThan(power.in);
      expect(fast.out, provider).toBeLessThan(power.out);
    }
  });

  it("the judge tier falls back to the new fast model", () => {
    expect(reg.tierModel("openai", "judge")).toBe("gpt-6-luna");
  });

  it("an adopter's configured tiers still win", () => {
    const pinned = new ProviderRegistry({
      tiers: { openai: { fast: "gpt-4.1-mini", power: "gpt-4.1" } },
    });
    expect(pinned.tierModel("openai", "fast")).toBe("gpt-4.1-mini");
    expect(pinned.tierModel("openai", "power")).toBe("gpt-4.1");
  });

  it("prices the new defaults at the published rates", () => {
    // $/MTok x 0.1 = cents per 1K tokens.
    expect(BUILTIN_PRICING["gpt-6.2-sol"]).toMatchObject({ in: 0.2, out: 1.0 });
    expect(BUILTIN_PRICING["gpt-6-luna"]).toMatchObject({ in: 0.01, out: 0.05 });
    expect(BUILTIN_PRICING["gemini-3.8-flash"]).toMatchObject({ in: 0.15, out: 0.75 });
  });
});
