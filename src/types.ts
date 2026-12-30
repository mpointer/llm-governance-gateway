// Adapter interfaces — the seam that replaces the original app's direct
// Drizzle/Turso and Upstash dependencies. Bring your own storage; memory
// implementations (./adapters/memory.js) work out of the box for dev/test.

export interface UsageEntry {
  userId?: string | null;
  /** Tenant this row belongs to. null/undefined = unscoped (single-tenant). */
  orgId?: string | null;
  app?: string | null;
  route?: string | null;
  promptSlug?: string | null;
  /**
   * Split, and deliberately not re-joined: `provider` is `"openai"` and `model`
   * is the BARE `"gpt-4.1"`, never `"openai:gpt-4.1"`. A store writing to its
   * own table under a prefixed convention has to reconstruct the id from both
   * fields.
   */
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostCents: number;
  cacheHit: boolean;
  traceId: string;
  durationMs?: number | null;
  /** Prompt-cache token counts (native Anthropic path). */
  cacheCreateTokens?: number | null;
  cacheReadTokens?: number | null;
  /** Server-side web searches performed (billed per request). */
  webSearches?: number | null;
  /** true when a requireZdr constraint was enforced on this call (audit). */
  zdrEnforced?: boolean | null;
  /**
   * Already truncated and passed through the configured encrypt hook (if
   * any): a store writes it verbatim. The shipped adapters do, deliberately;
   * encrypting again double-wraps silently (#53).
   */
  inputText?: string | null;
  outputText?: string | null;
  /**
   * Caller-defined attribution, passed to the store as-is.
   *
   * `userId`, `orgId`, `app`, `route` and `promptSlug` are the dimensions the
   * gateway itself reasons about (caps, cache scoping, routing). An adopter's
   * cost model routinely has one more that the gateway has no opinion on — a
   * background-job run id, a request id, a campaign — and with no home for it,
   * a store adapter has to drop it, losing attribution granularity the app had
   * before it routed through the gateway.
   *
   * The gateway never reads this. It is not part of the cache key, never
   * affects routing, and is not used for caps. It rides along to the ledger.
   *
   * Not encrypted by the `encrypt` hook, which covers `inputText`/`outputText`
   * only — so keep PII out of it, or encrypt it yourself before passing.
   */
  metadata?: Record<string, unknown> | null;
  /**
   * Guardrail verdicts for this call, one per hook that ran (pre, post), in
   * order. NULL when no guardrails are configured and on rows written before
   * 0.16.0. A blocked call still writes its row, with the block here, so an
   * audit sees blocks rather than silence.
   */
  guardrails?: import("./guardrails.js").GuardrailRecord[] | null;
  /**
   * true when a turn failed past its point of no return: a `streamText` turn
   * that ended with the degraded notice, or a `generateText` turn that failed
   * after a tool had run.
   */
  degraded?: boolean | null;
  /** true when the caller aborted a `streamText` or `generateText` turn; the token counts are estimates. */
  aborted?: boolean | null;
  /**
   * Which layer of model resolution chose this row's model. Written only
   * when `GatewayConfig.slugPinWins` is on, and only on rows for a model
   * call (not cache hits, tool rows or the judge). Absent otherwise.
   */
  routedBy?: RoutedBy | null;
  /**
   * Run lineage. Set on every row a call writes when the call carried a
   * governed run (`gateway.startRun()`), absent otherwise and on rows written
   * before 0.18.0. `runId` groups the rows of one agent run; `stepIndex` is
   * the 0-based position of the governed call within it (every row that call
   * writes shares it: failed links, the judge, the final row); `parentRunId`
   * is set when the run is a child of another. A store that ignores unknown
   * fields needs no change, but a store that drops these loses the ability to
   * answer "what did this run cost".
   */
  runId?: string | null;
  stepIndex?: number | null;
  parentRunId?: string | null;
  createdAt: Date;
}

export interface SpendCapEvent {
  userId?: string | null;
  /** Tenant whose cap was hit. null/undefined = unscoped (single-tenant). */
  orgId?: string | null;
  capCents: number;
  spentCents: number;
  route?: string | null;
  wouldBlock: boolean;
  /**
   * Whether this breach actually threw. true under `caps.mode: "enforce"`,
   * false under "observe".
   *
   * `wouldBlock` alone cannot answer "did we block, or only measure?" — it is
   * true in both modes. Without this flag, rows written before and after an
   * operator flips from observe to enforce are indistinguishable, which defeats
   * the point of measuring first. undefined on rows written before 0.11.0.
   */
  enforced?: boolean | null;
  /** Set when the cap that was hit is a governed run's budget (0.18.0). */
  runId?: string | null;
  createdAt: Date;
}

export interface JudgeScore {
  usageLogId: string | number;
  rubric: Record<string, number>;
  overallScore: number;
  createdAt: Date;
}

/** Persistence for usage accounting, spend-cap events, and judge scores. */
export interface UsageStore {
  logUsage(entry: UsageEntry): Promise<string | number>;
  /**
   * Sum of estimatedCostCents since `since`, excluding cache hits.
   * The window is `createdAt >= since` (inclusive) with no upper bound; the
   * gateway's caps pass UTC midnight. Each row's cost is fractional cents,
   * never rounded, so this is an exact sum: round once, at the end, when
   * comparing against another ledger.
   * userId === undefined → ALL identities (global circuit breaker).
   * userId === null      → anonymous-only spend.
   *
   * `orgId` scopes the sum to one tenant. undefined = unscoped, which is
   * exactly the pre-multi-tenant behavior; a store that ignores the argument
   * keeps working as a single-tenant store. When set, the "global" circuit
   * breaker becomes per-org — one tenant's spend must never trip another's.
   */
  sumSpendCents(since: Date, userId?: string | null, orgId?: string | null): Promise<number>;
  recordSpendCapEvent(event: SpendCapEvent): Promise<void>;
  saveJudgeScore(score: JudgeScore): Promise<void>;
  /** Per-user daily cap override in cents, or undefined to use config default. */
  getUserDailyCapCents?(userId: string, orgId?: string | null): Promise<number | undefined>;
  /**
   * Per-org daily cap override in cents. Optional; when absent the gateway
   * falls back to SpendCapConfig.orgDailyCents.
   */
  getOrgDailyCapCents?(orgId: string): Promise<number | undefined>;
}

export interface PromptDefault {
  slug: string;
  body: string;
  description?: string;
  category?: string;
  /** Required {{placeholder}} names; used to validate edited bodies. */
  variables: string[];
  modelHint?: string;
  /** See `StoredPrompt.tierModels`. A stored row's own value wins. */
  tierModels?: SlugTierModels;
  /** See `StoredPrompt.fallbackModels`. A stored row's own value wins. */
  fallbackModels?: string[];
}

/** A slug's fast and power models. Both, or neither. */
export interface SlugTierModels {
  fast: string;
  power: string;
}

export interface StoredPrompt {
  slug: string;
  body: string;
  /**
   * The slug's model. With `GatewayConfig.slugPinWins` it pins the call:
   * the slug names the model, and code never does.
   */
  modelHint?: string | null;
  providerOverride?: string | null;
  temperature?: number | null;
  /**
   * A fast and a power model for this slug; the call's `tier` picks one.
   * Rare: for a slug behind a user-facing fast/power switch, such as a chat.
   * Read only with `slugPinWins`. Null or absent falls back to the code
   * default's (`PromptDefault.tierModels`).
   */
  tierModels?: SlugTierModels | null;
  /**
   * Models to try, in order, after the slug's own model fails, before the
   * configured chain. Read only with `slugPinWins`. Null or absent falls back
   * to the code default's.
   */
  fallbackModels?: string[] | null;
}

/**
 * Which layer of model resolution decided the model a row was written for.
 * `"slug"` is the slug's own model, `"slug-fallback"` one of its
 * `fallbackModels`, and `"chain"` after either means the slug's models all
 * failed. `"router"` is reserved for a content router that does not exist yet.
 */
export type RoutedBy =
  | "router"
  | "slug"
  | "slug-fallback"
  | "admin-pin"
  | "task-override"
  | "task-default"
  | "chain"
  | "default";

/**
 * Prompt override layer (DB-as-override, code-as-fallback). Optional — when
 * absent, prompt bodies come solely from config.promptDefaults.
 */
export interface PromptStore {
  /** `orgId` scopes the lookup to one tenant; undefined = the global prompt. */
  getPrompt(slug: string, orgId?: string | null): Promise<StoredPrompt | undefined>;
  /** Seed a code default so it becomes visible/editable in an admin UI. */
  seedPrompt?(def: PromptDefault, orgId?: string | null): Promise<void>;
}

export interface CacheStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

export interface RateLimitResult {
  success: boolean;
  remaining: number;
  limit: number;
}

export interface RateLimiter {
  limit(identifier: string): Promise<RateLimitResult>;
}

export type ProviderId =
  | "anthropic"
  | "google"
  | "openai"
  | "openrouter"
  | "venice"
  | "together"
  | "huggingface";

export interface ChainLinkConfig {
  provider?: ProviderId;
  /** Custom endpoint name (ProviderConfig.endpoints or ollama/vllm/lmstudio
   *  preset). Mutually exclusive with `provider` and `factory`. */
  endpoint?: string;
  /** Provider factory name (ProviderConfig.factories). Mutually exclusive
   *  with `provider` and `endpoint`. */
  factory?: string;
  model: string;
  /** Falls back to the provider's configured/env API key when omitted. */
  apiKey?: string;
  /**
   * Per-link temperature. `null` = NEVER send temperature on this link (for
   * models that 400 on non-default values, e.g. claude-sonnet-5); a number
   * pins it. Resolution: link (incl. null) > call-level > prompt-config.
   * Note: an unsupported-temperature 4xx is deliberately non-retryable, so
   * without this override a bad temperature on the primary link fails the
   * call rather than falling through the chain.
   */
  temperature?: number | null;
  /**
   * Bring-your-own AI SDK model (Azure, Bedrock, custom base URLs, test
   * fakes). When set, provider/model are used for attribution/pricing only.
   */
  languageModel?: import("ai").LanguageModel;
}

/**
 * Optional dynamic model configuration (e.g. an admin table). When absent,
 * the static config/env fallback path is used.
 */
export interface ModelConfigStore {
  /**
   * Hard-pin override; bypasses the chain entirely. Null = use the chain.
   * `orgId` scopes the pin to one tenant; undefined = the global pin.
   *
   * `tier` is the call's own `RunStructuredOptions.tier`/`RunTextOptions.tier`
   * ("fast" | "power"), passed through so a store CAN honor a caller's
   * explicit capability request even when an admin has hard-pinned a model —
   * an adopter that needs "an explicit tier always beats the admin pin" (never
   * silently downgrade a caller's requested capability) implements that by
   * returning `null` here when `tier` is set, falling through to task/chain
   * resolution instead. Optional and additive: a store whose `getOverride`
   * takes zero or one parameter remains a valid implementation (TypeScript
   * structural typing — same convention as the pre-existing `orgId` param),
   * and the gateway's own default resolution order is unchanged for any
   * store that ignores it.
   */
  getOverride(
    orgId?: string | null,
    tier?: "fast" | "power",
  ): Promise<{ provider: ProviderId; model: string } | null>;
  /**
   * Failover chain in priority order (primary → fallback → ...).
   * `orgId` scopes the chain to one tenant; undefined = the global chain.
   */
  getChain(orgId?: string | null): Promise<ChainLinkConfig[]>;
  /**
   * Admin-pinned model id for the model-graded judge, e.g.
   * "openai:gpt-4.1-mini". Optional: a store that does not implement it is
   * unchanged, and the judge falls back to config then to the default
   * provider's fast tier.
   *
   * This is what lets an operator pin the judge to a cheap, ZDR-compliant
   * model on a DIFFERENT provider than the default — the coupling finding
   * 3.4 objected to.
   */
  getJudgeModel?(orgId?: string | null): Promise<string | null | undefined>;
}

export interface ModelPricing {
  /** Cents per 1K input tokens. */
  in: number;
  /** Cents per 1K output tokens. */
  out: number;
  /** Cents per 1K cache-write tokens. Default: 1.25 × in (Anthropic ratio). */
  cacheWrite?: number;
  /** Cents per 1K cache-read tokens. Default: 0.1 × in (Anthropic ratio). */
  cacheRead?: number;
  /**
   * ISO date (YYYY-MM-DD) the rate was last checked against the vendor's
   * price page. Optional on rates you register; every built-in rate carries
   * one, and `scripts/pricing-staleness.mjs` fails the monthly workflow when
   * the newest built-in date is more than a quarter old. A spend cap
   * enforced against stale rates caps the wrong number.
   */
  asOf?: string;
}

export interface ProviderConfig {
  /**
   * Keys for the built-in chat providers, and for embedding-only providers
   * such as `voyage`. Widened from the ProviderId-only map so an
   * embeddings provider does not have to masquerade as a chat provider to
   * carry a key; the narrower shape is still assignable.
   */
  apiKeys?: Partial<Record<ProviderId, string>> & Record<string, string | undefined>;
  defaultProvider?: ProviderId;
  defaultModel?: string;
  /** fast = cheapest tier, power = most capable; merged over built-ins. */
  tiers?: Partial<Record<ProviderId, ProviderTiers>>;
  /**
   * Throw instead of warning when a call falls through to the library's
   * last-resort default provider/model. Off by default so existing callers
   * are unaffected; on for deployments that want an inherited provider bias
   * to be impossible rather than merely discouraged.
   */
  requireExplicitDefault?: boolean;
  /**
   * Throw `InvalidModelHintError` instead of dropping a
   * `promptConfig.modelHint` that does not resolve to a usable model id.
   *
   * Off by default, so the shipped behavior is unchanged: a rejected hint is
   * warned about once and the call falls through to the admin's pinned model
   * or the configured default. That is graceful, and it is also silent — the
   * call runs a DIFFERENT model than the prompt asked for, and neither the
   * response nor the usage row says so. A deployment whose hint vocabulary is
   * a small controlled set (a fixed tier label per prompt, say) would rather
   * fail loudly than pay for the wrong model.
   *
   * Same shape as `requireExplicitDefault`: warn by default, throw only when
   * an adopter opts in. Applies wherever a `modelHint` is resolved — both the
   * admin-override and no-chain default branches of `runStructured`.
   */
  throwOnInvalidModelHint?: boolean;
  /**
   * Merged over built-in pricing; add entries for models you use.
   *
   * **Keys are BARE model ids** — `"gpt-4.1"`, not `"openai:gpt-4.1"` — because
   * that is what a chain link carries and what the cost lookup uses. This is
   * deliberately the opposite convention to `tasks.defaults` and
   * `ChainLinkConfig.model`, which DO take the scheme prefix.
   *
   * Prefixed keys are normalised for you rather than ignored, so both forms
   * work. Before 0.12.0 a prefixed key silently registered something nothing
   * read, and every call for that model was priced at the fallback estimate.
   */
  pricing?: Record<string, ModelPricing>;
  /**
   * Custom OpenAI-compatible endpoints (local/self-hosted serving: Ollama,
   * vLLM, LM Studio, or anything speaking the protocol). Model ids use the
   * endpoint name as prefix: "ollama:llama3.3", "vllm:qwen2.5-72b".
   * Presets exist for ollama/vllm/lmstudio with localhost defaults.
   * Endpoint tokens are logged but cost $0 and never count against spend
   * caps — caps are about real money. Endpoints default to ZDR (self-hosted);
   * override via `retention` if yours is shared infrastructure.
   */
  endpoints?: Record<string, { baseURL: string; apiKey?: string; apiKeyEnv?: string }>;
  /**
   * Provider factories for clouds that need structured auth/config (Bedrock,
   * Azure, Vertex, watsonx — see docs/design/enterprise-providers.md). BYO
   * cloud SDK: the factory returns a ready AI SDK LanguageModel. Model ids
   * use the factory name as prefix: "bedrock:anthropic.claude-...".
   * Unlike local endpoints, factory models cost REAL money: pricing comes
   * from `pricing` entries (fallback warns, never silent $0) and factories
   * are NOT ZDR unless asserted in `retention`.
   */
  factories?: Record<
    string,
    {
      model: (modelId: string) => import("ai").LanguageModel;
      /** Optional discovery hook for doctor/admin UIs. */
      listModels?: () => Promise<string[]>;
    }
  >;
  /** Fallback pricing for unknown models (default: conservative mid-tier). */
  fallbackPricing?: ModelPricing;
  /** Cents per server-side web search request. Default 1 (≈$10/1k). */
  webSearchCentsPerCall?: number;
  /**
   * CALLER-ASSERTED zero-data-retention status, keyed by provider id or
   * "provider:model". ZDR is a contractual property of YOUR account (e.g. an
   * Anthropic ZDR addendum) — the library cannot detect it and will not
   * pretend to. Missing entry = NOT ZDR (fail closed).
   */
  retention?: Record<string, { zdr: boolean; note?: string }>;
}

/**
 * Named model tiers per provider. `judge` is a first-class tier alongside
 * fast/power: the model-graded judge runs in the request path on every
 * sampled call, so which model it uses is a governance decision an operator
 * makes deliberately — not something it should inherit from whichever
 * provider happens to be the default.
 *
 * There is no BUILT-IN judge model for any provider. An unset judge tier
 * falls back to that provider's `fast` tier, which is the pre-tier behavior.
 */
export interface ProviderTiers {
  fast?: string;
  power?: string;
  judge?: string;
}

export interface SpendCapConfig {
  /** Per-user daily cap in cents. 0 disables. Default 200. */
  userDailyCents?: number;
  /** Anonymous-identity daily cap in cents. 0 disables. Default 100. */
  anonDailyCents?: number;
  /**
   * App-wide daily circuit breaker in cents. 0 disables. Default 5000.
   *
   * When a call carries an orgId, this breaker is evaluated against THAT
   * ORG's spend only — one tenant must never trip another tenant's breaker.
   * Unscoped calls keep summing everything, exactly as before.
   */
  globalDailyCents?: number;
  /**
   * Per-org daily cap in cents. 0 disables. Unset = no separate org cap
   * (the org-scoped circuit breaker above still applies). Only consulted for
   * calls that carry an orgId.
   */
  orgDailyCents?: number;
  /**
   * What a breached cap does. Default "enforce" — the pre-0.11 behavior.
   *
   * "observe" evaluates every cap and records the breach (with
   * `wouldBlock: true`, and `enforced: false`) but never throws. It exists for
   * the incremental adoption path: route real traffic through the gateway and
   * measure what your thresholds WOULD have blocked before trusting them
   * against real spend.
   *
   * This is not the same as setting the caps to 0. A zero cap skips the spend
   * sum and the cap event entirely — there is nothing to look at afterwards.
   * Observe mode does the whole computation and writes the audit row; only the
   * throw is suppressed.
   *
   * In observe mode every cap is evaluated rather than stopping at the first
   * breach, so one call can record a global, an org and a per-user breach. In
   * enforce mode the first one throws, exactly as before.
   *
   * Two things this deliberately does NOT relax:
   *   - The judge's budget-aware self-skip still declines to run when its
   *     estimated cost would cross the global cap. Observe mode suppresses
   *     blocking the CALLER's request, not the gateway's own thrift with
   *     optional spend — an observe mode that silently costs MORE than enforce
   *     would be a bad surprise. Raise `globalDailyCents` (or set it to 0)
   *     during a trial if you want full judge coverage.
   *   - `batch({ maxCostCents })` still throws. That is a ceiling the caller
   *     passed for one specific call, not a governance threshold on trial.
   */
  mode?: "observe" | "enforce";
}

/**
 * Optional dynamic per-task model overrides (e.g. an admin "AI & Cost" table).
 */
export interface TaskOverrideStore {
  /**
   * task name → model id ("claude-sonnet-4-6", "openai:gpt-4.1", ...), or an
   * ordered chain. A store returning the single-id form is unchanged and
   * still assignable.
   * `orgId` scopes the overrides to one tenant; undefined = global.
   */
  getOverrides(orgId?: string | null): Promise<Record<string, TaskModelSpec>>;
}

/**
 * Task-based routing: name the call sites ("enrich", "summarize", "judge"),
 * assign each a default model in code, and optionally let an admin store
 * override models per task at runtime.
 */
/**
 * A task's model: a single id, or an ordered failover chain the gateway walks
 * on retryable errors and attempt timeouts.
 *
 * The array form IS the role chain FMA and CareerPointers already model as
 * primary/fallback/backup2 — the roles are positions, so the gateway needs no
 * separate role vocabulary to express them:
 *   ["claude-sonnet-4-6", "openai:gpt-4.1", "google:gemini-3.1-flash-lite"]
 *      primary             fallback          backup2
 */
export type TaskModelSpec = string | string[];

export interface TaskRoutingConfig {
  /** task name → default model id, or an ordered chain. Bare ids are Anthropic; prefix others ("openai:", "google:", "openrouter:", "venice:"). */
  defaults: Record<string, TaskModelSpec>;
  /** Human labels for admin UIs. */
  labels?: Record<string, string>;
  /** Per-task governance constraints (e.g. { intake: { requireZdr: true } }). */
  constraints?: Record<string, { requireZdr?: boolean }>;
  store?: TaskOverrideStore;
  /**
   * When true, a task with an entry in `store` outranks a
   * `ModelConfigStore.getOverride()` pin. Code defaults still lose to the pin.
   * Default false: the pin skips the task layer and the store is never read.
   */
  overridesBeatPin?: boolean;
  /** Override cache TTL ms (default 30s). */
  overrideTtlMs?: number;
}

/**
 * Model-graded judge configuration (per-call, with gateway-level defaults).
 * Distinct from the legacy `judgeRubric` callback, which is caller-computed
 * and free; this one spends real tokens and is therefore sampled and
 * budget-aware.
 */
export interface JudgeConfig {
  /** Criterion name → plain-language description given to the judge model. */
  criteria: Record<string, string>;
  /** Fraction of eligible calls judged (0..1). Default from gateway, else 1. */
  sampleRate?: number;
  /** Prefixed model id for the judge. Default: gateway judge model, else the
   *  default provider's fast tier. Use a cheap model — this runs in-path. */
  model?: string;
  /** "observe" (default): record scores. "gate": throw JudgeGateError when
   *  overallScore falls below threshold (scores are still persisted first). */
  mode?: "observe" | "gate";
  /** Minimum acceptable overall score (0-5 scale) for gate mode. Default 3. */
  threshold?: number;
}

export interface JudgeDefaults {
  model?: string;
  sampleRate?: number;
  /** Injectable RNG for deterministic sampling in tests. Default Math.random. */
  random?: () => number;
}

/**
 * Observability export hooks: integrate with OTel/Langfuse/metrics, don't
 * compete with them. Hooks fire AFTER the durable UsageStore write,
 * fire-and-forget: a throwing or rejecting hook is swallowed (warned once
 * per hook) and never breaks or slows the governed call. Note `inputText`/
 * `outputText` on the entry are already encrypted when an encrypt hook is
 * configured — the at-rest guarantee extends to whatever your exporter does.
 */
export interface ObservabilityHooks {
  /** Every usage row: generations, embeddings, cache hits, judge calls. */
  onUsage?: (entry: UsageEntry & { id: string | number }) => void | Promise<void>;
  /** A spend cap blocked a call. */
  onSpendCapEvent?: (event: SpendCapEvent) => void | Promise<void>;
  /** A judge (caller rubric or model-graded) scored a response. */
  onJudgeScore?: (score: JudgeScore) => void | Promise<void>;
  /**
   * A streaming link was abandoned and the gateway failed over to the next.
   * Fire-and-forget, like the others — an export hook must never break the
   * stream it is reporting on.
   */
  onStreamFailover?: (event: {
    traceId: string;
    provider: string;
    model: string;
    reason: "stall" | "retryable";
    hadPartialOutput: boolean;
  }) => void | Promise<void>;
}

/**
 * Bounds on outbound provider calls. See
 * docs/design/timeouts-and-deadlines.md.
 *
 * Streaming uses chunk-relative clocks rather than a total-duration cap: a
 * long stream that is actively producing tokens is healthy, silence is not.
 */
export interface TimeoutConfig {
  /**
   * Bound on ONE provider attempt. Default 60_000 — the value the AI SDK
   * paths have always used. Each retry gets a fresh window.
   */
  attemptMs?: number;
  /**
   * Bound on the WHOLE governed operation: every chain link, retry, and
   * backoff sleep within one runStructured/runText call.
   *
   * Default undefined = unbounded, which is the pre-S4 behavior. Worth
   * setting on a platform with its own function deadline (a 3-link chain can
   * otherwise run for minutes), since the usage row is written after
   * generation returns and a platform kill loses it.
   */
  deadlineMs?: number;
  /** Time allowed to a stream's FIRST emission. Default 60_000. 0 disables. */
  streamFirstChunkMs?: number;
  /** Time allowed since a stream's LAST emission. Default 60_000. 0 disables. */
  streamStallMs?: number;
}

export interface GatewayConfig {
  usage: UsageStore;
  cache?: CacheStore;
  rateLimiter?: RateLimiter;
  prompts?: PromptStore;
  promptDefaults?: PromptDefault[];
  modelConfig?: ModelConfigStore;
  tasks?: TaskRoutingConfig;
  providers?: ProviderConfig;
  caps?: SpendCapConfig;
  /** Gateway-level defaults for the model-graded judge. */
  judge?: JudgeDefaults;
  /**
   * Native Anthropic path (opt-in). Pass a @anthropic-ai/sdk client (or
   * structural equivalent). Calls that set `anthropic:` options route
   * Anthropic links through this client for thinking / prompt caching /
   * web search; every other provider stays on the AI SDK path.
   */
  anthropic?: import("./anthropic-native.js").NativeAnthropicConfig;
  /** Governed batch processing (Anthropic Message Batches). See
   *  docs/design/batch-processing.md. */
  batch?: import("./batch.js").BatchConfig;
  /** Deterministic mock mode: no provider calls; responders supply outputs. */
  mock?: boolean;
  /**
   * Which provider errors are transient: retried on the same link, and on a
   * stream, failed over. Replaces the built-in `isRetryable` (HTTP 429 and
   * 5xx only) everywhere. Compose with it to widen rather than replace, e.g.
   * to retry network errors that carry no status:
   *
   *   isRetryable: (err) => isRetryable(err) || isNetworkError(err)
   *
   * A caller abort and our own attempt timeout are decided before this runs,
   * so the predicate never turns them into retries.
   */
  isRetryable?: (err: unknown) => boolean;
  /** Tag written to every usage row (multi-app deployments). */
  appId?: string;
  /**
   * Default tenant for every call this instance makes. Per-call `orgId` wins.
   *
   * Leave unset for a single-tenant deployment — behavior is then identical to
   * before org scoping existed. Set it when one gateway instance serves one
   * tenant; pass per-call `orgId` when one instance serves many.
   */
  orgId?: string;
  /** Cache TTL in seconds. Default 24h. */
  cacheTtlSeconds?: number;
  /**
   * Include a fingerprint of the resolved prompt in the cache key, so editing
   * a prompt makes prior cached answers unreachable instead of stale.
   * Default false, which is the pre-0.13 behaviour exactly.
   *
   * **Turn this on if prompts are editable at runtime.** Without it, publishing
   * a new prompt version changes nothing for any input already cached until the
   * TTL expires (24h by default): the cache is read BEFORE the prompt is
   * loaded, and the prompt is not part of the key. The admin sees a successful
   * edit, production keeps serving the old version, and nothing reports a
   * problem.
   *
   * The cost, and the reason this is opt-in rather than the default: the prompt
   * must be loaded before the cache can be consulted, so every cache HIT gains
   * a `PromptStore.getPrompt` round-trip. Deployments with static
   * `promptDefaults` and no prompt store gain nothing from this and should
   * leave it off; the in-memory default path makes the extra load nearly free,
   * but a DB-backed store on a hot path will feel it.
   *
   * Keys are unchanged when off, so an existing cache survives the upgrade.
   * Turning it ON invalidates every existing entry once, by design.
   */
  invalidateCacheOnPromptChange?: boolean;
  /**
   * Bounds on outbound provider calls. See
   * docs/design/timeouts-and-deadlines.md. Per-call options override these:
   * per call > this config > built-in default.
   */
  timeouts?: TimeoutConfig;
  /**
   * Optional at-rest encryption for logged prompt/output snapshots and cached
   * values. Both must be provided together.
   */
  encrypt?: (plaintext: string) => string;
  decrypt?: (ciphertext: string) => string;
  /** Returns true when a stored string is ciphertext from `encrypt`. */
  isEncrypted?: (value: string) => boolean;
  /** Export hooks for OTel/Langfuse/metrics. See ObservabilityHooks. */
  observability?: ObservabilityHooks;
  /**
   * Pre/post guardrail hooks run on every governed call: `runStructured`,
   * `runText`, `streamStructured`, and per item in `submitBatch` (pre) and
   * `reconcileBatch` (post). Cache hits run them too. Mock mode runs them, so
   * CI can test policy. Verdicts are ledgered on the usage row. Fail closed
   * on hook error unless `failOpen` is set. See docs/design/guardrail-hooks.md.
   */
  guardrails?: import("./guardrails.js").GuardrailConfig;
  /**
   * Price and limits per tool, keyed by the tool's name. Setting this (even
   * to `{}`) turns on tool governance for `streamText`: every tool call the
   * loop executes is checked against its policy, passed through
   * `guardrails.tool`, and ledgered on a row of its own (`provider: "tool"`).
   * A tool with no entry runs uncapped at 0¢ and warns once;
   * `gateway.preflightTools()` turns that into a startup error. Unset (and no
   * `guardrails.tool`), tools run exactly as before.
   */
  toolPolicy?: Record<string, import("./tools.js").ToolPolicy>;
  /**
   * The slug names the model. Off by default, and off means model resolution
   * is exactly what it was. On, a slug whose prompt row (or code default)
   * pins a model is routed by that pin ahead of the admin pin, the task and
   * the chain:
   *
   *   1. `tierModels[tier]` when the row has `tierModels` and the call passed
   *      a tier; otherwise `modelHint`; otherwise `tierModels.power`.
   *   2. then the row's `fallbackModels`, in order;
   *   3. then the configured chain. The admin pin and the task are skipped.
   *
   * A slug that pins nothing resolves as before. ZDR filters every layer,
   * and a ZDR-required call whose slug models are all ineligible throws
   * `ZdrViolationError` instead of walking the chain. Every model row then
   * carries `routedBy`. See docs/design/model-naming.md.
   */
  slugPinWins?: boolean;
  /**
   * ZDR locks set in code. A call to a slug in `slugs` is ZDR-required
   * whatever the call or its task says, on every method that takes a slug.
   * A lock is a security decision, so it lives here and not on the prompt
   * row an admin can edit. Independent of `slugPinWins`.
   */
  zdr?: { slugs?: string[] };
  /**
   * Calls that a per-identity limit must never refuse. A call to a slug in
   * `exemptSlugs` skips the rate limiter (it is neither checked nor counted)
   * and the per-user or anonymous daily cap, on every method that takes a
   * slug. It is for calls made about a user rather than for them: a crisis
   * or abuse classifier has to run for the user who has just hit their cap.
   *
   * What still applies: the app-wide circuit breaker, the per-org cap, run
   * limits, guardrails and ZDR. The call is ledgered under the user as usual,
   * so its cost still counts toward that user's total for their other calls.
   * An exemption is a policy decision, so it lives here and not on the call
   * or the prompt row. `describePolicy()` lists the slugs.
   */
  userLimits?: { exemptSlugs?: string[] };
}
