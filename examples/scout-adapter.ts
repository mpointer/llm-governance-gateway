// Scout on the gateway: the host adapter between Scout's model seam
// (`ScoutConfig.gateway`, and the safety kernel's `StructuredModel` and
// `PromptStore`) and a `Gateway` from this package.
//
// Scout declares its seam structurally and never imports a pipeline, so a
// host writes this file once. What it maps:
//
//   Scout call                     gateway call       why that one
//   chat turn (stream, tools)      streamText         same failure contract
//   title, summary                 generateText       caller-built system + one message
//   safety classifiers             runStructured      schema in, parsed object out
//   getPrompt                      getPrompt          the row an admin edits, else Scout's default
//
// One Scout turn is one governed run. Scout mints a trace id per turn and
// puts it on every call the turn makes (the chat, the title, the classifiers);
// the adapter starts a run with that id, so the turn's rows share a `runId`
// in the ledger and one optional budget covers all of them.
//
// Routing: no `resolveModel`. Scout passes no model handle and the gateway
// routes by slug, which is what `GatewayConfig.slugPinWins` is for.
//
// SAFETY CALLS MUST NOT SHARE THE USER'S LIMITS. A user who is over their
// daily cap or rate limit would otherwise have their crisis classifier refused
// along with their chat, and Scout's safety kernel fails open: it swallows the
// refusal and no alert fires. List the kernel's slugs in the gateway's config:
//
//   new Gateway({ ..., userLimits: { exemptSlugs: Object.values(CONTENT_SAFETY_SLUGS) } })
//
// Their calls still land in the ledger under the user; they are just never
// refused for that user's spend or rate. The adapter cannot set this for you,
// so it warns the first time a structured call is refused by a per-user
// limit. The kernel makes structured calls that are not safety checks too
// (feedback intent), so the warning says "if it is a safety check"; an
// adapter that knows the kernel's slugs should warn only for those.
// The app-wide breaker, the org cap and the turn's budget still apply to
// them. The safety calls are a turn's first calls, so the turn's budget
// cannot run out before they start.
//
// Sizing note: a turn makes up to five governed calls (crisis classifier,
// feedback intent, topic gate, title, chat). The rate limiter counts calls,
// not turns, and does not count the exempt ones.

import type { StopCondition, ToolSet } from "ai";
import {
  type Gateway,
  type GovernedRun,
  GuardrailError,
  RateLimitError,
  RunLimitError,
  SpendCapError,
  ZdrViolationError,
} from "llm-governance-gateway";
import type {
  GatewayCallContext,
  GatewayStream,
  RefusalReason,
  ResolvedPrompt,
  Gateway as ScoutGateway,
  StreamDone,
} from "@pointer/scout/core";
import type {
  ModelCallContext,
  PromptStore as SafetyPromptStore,
  StructuredModel,
} from "@pointer/ai-safety/gateway";

export interface ScoutSeamOptions {
  gateway: Gateway;
  /** Ledger `app` tag for every Scout call. */
  app?: string;
  /**
   * Budget for one chat turn, in cents, across every call the turn makes.
   * The gateway refuses the call that would exceed it, and stops a tool loop
   * that spends it. Omit to group the turn's rows without a budget.
   */
  turnBudgetCents?: number;
  /**
   * Which slug names the chat call. `"call"` (default) uses Scout's own
   * `scout-chat`, one ledger group and one model for every role. `"role"`
   * uses the role prompt's slug, so each role's prompt row names its chat
   * model; `scout-chat` then moves to `metadata.scoutSlug`.
   */
  chatSlug?: "call" | "role";
  /** The slug holding a language's variant of a prompt. Default: no variants. */
  localizedSlug?: (slug: string, language: string) => string;
}

/** A turn's run is dropped this long after its first call. */
const TURN_TTL_MS = 10 * 60_000;

/**
 * Which of Scout's refusal messages a gateway error calls for, or undefined
 * when the error is a failure and not a refusal.
 */
export function refusalReason(err: unknown): RefusalReason | undefined {
  // An app-wide cap (`scope: "global"`) lands on "spend-cap" too. Scout has no
  // "busy" reason, and its spend-cap message at least says when to come back.
  if (err instanceof SpendCapError) return "spend-cap";
  if (err instanceof RateLimitError) return "rate-limit";
  if (err instanceof GuardrailError) return "guardrail";
  if (err instanceof RunLimitError) return "run-limit";
  if (err instanceof ZdrViolationError) return "policy";
  return undefined;
}

export function createScoutSeam(opts: ScoutSeamOptions): {
  gateway: ScoutGateway;
  structuredModel: StructuredModel;
  promptStore: SafetyPromptStore;
} {
  const { gateway } = opts;

  // traceId -> the turn's run. A Map iterates in insertion order, so the
  // oldest turns are first and the sweep stops at the first live one.
  const turns = new Map<string, { run: GovernedRun; startedAt: number }>();
  function runFor(traceId: string | undefined): GovernedRun | undefined {
    if (!traceId) return undefined;
    const now = Date.now();
    for (const [id, turn] of turns) {
      if (now - turn.startedAt < TURN_TTL_MS) break;
      turns.delete(id);
    }
    let turn = turns.get(traceId);
    if (!turn) {
      const run = gateway.startRun({ id: traceId, budgetCents: opts.turnBudgetCents });
      turn = { run, startedAt: now };
      turns.set(traceId, turn);
    }
    return turn.run;
  }

  /** The identity and attribution every governed call carries. */
  const who = (call: { userId?: string | null; orgId?: string | null; traceId?: string }) => ({
    userId: call.userId ?? undefined,
    orgId: call.orgId ?? undefined,
    run: runFor(call.traceId),
    route: "scout",
    ...(opts.app ? { app: opts.app } : {}),
  });

  async function getPrompt(
    slug: string,
    defaultContent: string,
    language?: string,
  ): Promise<ResolvedPrompt> {
    // Scout's getPrompt carries no org, so this reads the unscoped row (or
    // the gateway's own org, when it was built for one). A store outage falls
    // back to Scout's default: a chat should not fail because the prompt
    // library is down.
    try {
      const localized =
        language && opts.localizedSlug
          ? await gateway.getPrompt(opts.localizedSlug(slug, language))
          : undefined;
      const found = localized ?? (await gateway.getPrompt(slug));
      if (found) {
        return {
          content: found.body,
          modelOverride: found.modelHint ?? null,
          temperature: found.temperature ?? null,
        };
      }
    } catch (err) {
      console.warn(
        `[scout-adapter] prompt store unreachable for "${slug}", using the default`,
        err,
      );
    }
    return { content: defaultContent, modelOverride: null, temperature: null };
  }

  const scout: ScoutGateway = {
    getPrompt,

    async generateText(params, tracked: GatewayCallContext) {
      // Errors propagate: the engine treats a failed title or summary as
      // non-fatal, and a refusal here has no user to tell.
      const out = await gateway.generateText({
        slug: tracked.promptSlug,
        system: params.system,
        messages: [{ role: "user", content: params.prompt }],
        temperature: params.temperature,
        tier: tracked.tier,
        ...who(tracked),
      });
      return { text: out.text };
    },

    streamText(params, tracked): GatewayStream {
      let settle!: (done: StreamDone) => void;
      const done = new Promise<StreamDone>((resolve) => {
        settle = resolve;
      });
      const byRole = opts.chatSlug === "role";

      // Scout's contract: `textStream` never throws and `done` always
      // resolves. Every way the gateway can refuse or fail ends up in `done`.
      async function* deltas(): AsyncGenerator<string> {
        let streamed = "";
        let settled = false;
        const finish = (d: StreamDone) => {
          settled = true;
          settle(d);
        };
        try {
          const turn = await gateway.streamText({
            slug: byRole ? tracked.systemPromptSlug : tracked.promptSlug,
            system: params.system,
            messages: params.messages,
            temperature: params.temperature,
            tools: params.tools as ToolSet,
            stopWhen: params.stopWhen as StopCondition<ToolSet>,
            signal: params.abortSignal,
            tier: tracked.tier,
            metadata: byRole
              ? { scoutSlug: tracked.promptSlug }
              : { systemPromptSlug: tracked.systemPromptSlug },
            ...who(tracked),
          });
          // Read below, unless the consumer stops reading first; a rejection
          // must not go unhandled in that case.
          turn.result.catch(() => {});
          for await (const delta of turn.textStream) {
            streamed += delta;
            yield delta;
          }
          const out = await turn.result;
          finish({
            text: out.text,
            usedModel: out.model,
            degraded: out.degraded,
            aborted: false,
            toolCalls: out.toolCalls as StreamDone["toolCalls"],
            // The run's budget cut the tool loop: the model never answered
            // from the last tool results, so say so after what did stream.
            ...(out.runStopped ? { refused: { reason: "run-limit" as const } } : {}),
          });
        } catch (err) {
          const reason = refusalReason(err);
          // A post-guardrail block arrives after the text streamed. It cannot
          // be unsaid, but it is kept out of `text` so Scout does not store
          // it and feed it back to the model as history on the next turn.
          const blockedOutput = err instanceof GuardrailError && err.hook === "post";
          finish({
            text: blockedOutput ? "" : streamed,
            usedModel: "",
            degraded: false,
            aborted: !reason && params.abortSignal?.aborted === true,
            toolCalls: [],
            ...(reason ? { refused: { reason } } : {}),
          });
        } finally {
          // The consumer stopped reading before the turn ended.
          if (!settled) {
            settle({
              text: streamed,
              usedModel: "",
              degraded: false,
              aborted: true,
              toolCalls: [],
            });
          }
        }
      }

      return { textStream: deltas(), done };
    },
  };

  // Safety slugs already warned about, so a misconfiguration is reported once
  // per slug and not on every message.
  const warnedSlugs = new Set<string>();
  function warnIfUserLimit(slug: string, err: unknown): void {
    const userLimit =
      err instanceof RateLimitError || (err instanceof SpendCapError && err.scope === "user");
    if (!userLimit || warnedSlugs.has(slug)) return;
    warnedSlugs.add(slug);
    console.warn(
      `[scout-adapter] the structured call "${slug}" was refused by a per-user limit. If it is ` +
        `a safety check, this user's message went unchecked: add "${slug}" to ` +
        `GatewayConfig.userLimits.exemptSlugs.`,
    );
  }

  const structuredModel: StructuredModel = {
    async generateObject(args, call?: ModelCallContext) {
      const slug = call?.slug ?? "scout-safety";
      const res = await gateway
        .runStructured({
          slug,
          // The two `never` casts: an app can end up with two installed copies
          // of zod (Scout's and the gateway's), and the compiler gives up
          // comparing their schema types. At runtime either copy's schema
          // works, and the gateway returns what the schema parsed.
          schema: args.schema as never,
          // The message is the whole prompt. It goes in as a variable, so
          // braces in a user's text are never read as a template.
          promptBody: "{{message}}",
          input: args.prompt,
          variables: (message) => ({ message }),
          system: args.system,
          tier: "fast",
          // A classifier's input is a user's raw message. Do not cache it.
          cache: false,
          ...who(call ?? {}),
        })
        .catch((err: unknown) => {
          warnIfUserLimit(slug, err);
          throw err;
        });
      return res.object as never;
    },
  };

  return { gateway: scout, structuredModel, promptStore: { getPrompt } };
}
