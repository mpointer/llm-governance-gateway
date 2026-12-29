// Type stubs for Scout's host seam, so examples/scout-adapter.ts typechecks in
// this repo's CI without Scout installed. Scout (`@pointer/scout`,
// `@pointer/ai-safety`) is a private workspace, not an npm package. These are
// the seam's types as of pointer-ai a05945a (2026-11-26), copied, not
// imported: in your app the imports resolve to the real packages and this
// file is not needed. If the adapter stops typechecking there, the seam moved
// and this copy is stale.

declare module "@pointer/scout/core" {
  export interface ResolvedPrompt {
    content: string;
    modelOverride: string | null;
    temperature: number | null;
  }

  export type RefusalReason = "spend-cap" | "rate-limit" | "guardrail" | "run-limit" | "policy";

  export interface StreamDone {
    text: string;
    usedModel: string;
    degraded: boolean;
    aborted: boolean;
    toolCalls: Array<{ toolName: string; input: unknown }>;
    refused?: { reason: RefusalReason };
  }

  export interface GatewayStream {
    /** Must never throw; failures surface via `done`. */
    textStream: AsyncIterable<string>;
    done: Promise<StreamDone>;
  }

  export type ModelTier = "fast" | "power";

  export interface GatewayCallContext {
    promptSlug: string;
    userId: string | null;
    orgId: string | null;
    traceId: string;
    tier: ModelTier;
    modelOverride?: string | null;
  }

  export interface Gateway {
    getPrompt(slug: string, defaultContent: string, language?: string): Promise<ResolvedPrompt>;
    resolveModel?(opts: {
      modelOverride?: string | null;
      tier: ModelTier;
      orgId: string | null;
      promptSlug: string;
    }): Promise<unknown>;
    generateText(
      params: { model?: unknown; system: string; prompt: string; temperature?: number },
      tracked: GatewayCallContext,
    ): Promise<{ text: string }>;
    streamText(
      params: {
        model?: unknown;
        system: string;
        messages: Array<{ role: "user" | "assistant"; content: string }>;
        temperature: number;
        tools: Record<string, unknown>;
        stopWhen: unknown;
        abortSignal?: AbortSignal;
      },
      tracked: GatewayCallContext & { userId: string; systemPromptSlug: string },
    ): GatewayStream;
  }
}

declare module "@pointer/ai-safety/gateway" {
  import type { z } from "zod";

  export interface PromptStore {
    getPrompt(
      slug: string,
      defaultContent: string,
      language?: string,
    ): Promise<{ content: string }>;
  }

  export interface ModelCallContext {
    slug: string;
    userId?: string | null;
    orgId?: string | null;
    traceId?: string;
  }

  export interface StructuredModel {
    generateObject<T>(
      args: { system: string; prompt: string; schema: z.ZodType<T> },
      call?: ModelCallContext,
    ): Promise<T>;
  }
}
