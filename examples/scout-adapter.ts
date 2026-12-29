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
//   getPrompt                      your PromptStore   the gateway has no public prompt read
//
// One Scout turn is one governed run. Scout mints a trace id per turn and
// puts it on every call the turn makes (the chat, the title, the classifiers);
// the adapter starts a run with that id, so the turn's rows share a `runId`
// in the ledger and one optional budget covers all of them.
//
// Routing: no `resolveModel`. Scout passes no model handle and the gateway
// routes by slug, which is what `GatewayConfig.slugPinWins` is for.
//
// Sizing note: a turn makes up to five governed calls (crisis classifier,
// feedback intent, topic gate, title, chat). The rate limiter counts calls,
// not turns.
//
// SAFETY CALLS MUST NOT SHARE THE USER'S LIMITS. On one gateway, a user who is
// over their daily cap or rate limit has their crisis classifier refused along
// with their chat, and Scout's safety kernel fails open: it swallows the
// refusal and no alert fires. The gateway has no per-call exemption, so pass
// `safetyGateway`: a second Gateway on the same usage store whose per-user cap
// and rate limit are off. Its calls land in the same ledger under the same
// user; they are just never refused for that user's spend.

import type { StopCondition, ToolSet } from "ai";
import {
  type Gateway,
  type GovernedRun,
  GuardrailError,
  type PromptStore,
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
  /** The same store the gateway was constructed with. */
  prompts: PromptStore;
  /**
   * The gateway the safety kernel's classifiers run on. Give it the same
   * `usage` store and no per-user cap or rate limit (see the note above).
   * Default: `gateway`, which is only right when that has no per-user limits.
   */
  safetyGateway?: Gateway;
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
  const { gateway, prompts } = opts;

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
    // Scout's getPrompt carries no org, so this reads the unscoped row. A
    // store outage falls back to Scout's default: a chat should not fail
    // because the prompt library is down.
    try {
      const localized =
        language && opts.localizedSlug
          ? await prompts.getPrompt(opts.localizedSlug(slug, language))
          : undefined;
      const row = localized ?? (await prompts.getPrompt(slug));
      if (row) {
        return {
          content: row.body,
          modelOverride: row.modelHint ?? null,
          temperature: row.temperature ?? null,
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

  const structuredModel: StructuredModel = {
    async generateObject(args, call?: ModelCallContext) {
      const res = await (opts.safetyGateway ?? gateway).runStructured({
        slug: call?.slug ?? "scout-safety",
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
      });
      return res.object as never;
    },
  };

  return { gateway: scout, structuredModel, promptStore: { getPrompt } };
}
