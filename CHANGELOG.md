# Changelog

Notable changes per release. This project follows [semantic versioning](https://semver.org/).

Still pre-1.0: the store interfaces (`UsageStore`, `PromptStore`,
`ModelConfigStore`, `TaskOverrideStore`, `RateLimiter`, `CacheStore`) are the SPI
adopters implement, and in practice they have only ever gained capability through
*optional* parameters — but they are not yet under a formal semver freeze. 1.0.0
is gated on a downstream integration proving the SPI holds, not on a date.

## Unreleased

### Changed

- **Three built-in tier defaults name current models.** This changes which
  model runs for any adopter who uses `tier: "fast"` or `tier: "power"` on
  OpenAI or Google without setting `ProviderConfig.tiers`.

  | Tier | Was | Now | Price per million tokens (in / out) |
  | --- | --- | --- | --- |
  | `openai` power | `gpt-4.1` | `gpt-6.2-sol` | $2 / $10 (was $2 / $8) |
  | `openai` fast | `gpt-4.1-mini` | `gpt-6-luna` | $0.10 / $0.50 (was $0.40 / $1.60) |
  | `google` power | `gemini-2.5-pro` | `gemini-3.8-flash` | $1.50 / $7.50 from 2027-01-01 |

  Why: OpenAI shuts `gpt-4.1` and `gpt-4.1-mini` down on 2027-01-14, and
  Google shut `gemini-2.5-pro` down on 2026-12-01 and has routed that id to
  `gemini-3.8-flash` since. The Google change therefore does not change the
  model that answers; it makes the ledger name it and price it. An unset
  `judge` tier follows `fast`, so an OpenAI judge moves to `gpt-6-luna` too.

  **To keep the old models until they shut down**, pin them:
  `providers: { tiers: { openai: { fast: "gpt-4.1-mini", power: "gpt-4.1" } } }`.

  **Not verified against the live APIs.** The choice was made from the
  vendors' model, price and deprecation pages. All three are reasoning models,
  and those pages do not say whether they accept a `temperature`, which the
  gateway sends when a prompt sets one. Try a call on each tier before relying
  on it.

- **Price rows for the three new defaults**, dated 2026-12-30.
  `gemini-3.8-flash` is priced at the rate Google charges from 2027-01-01,
  which is double the rate until then, so it over-counts for the last days of
  2026. OpenAI charges more for a request over 272K input tokens; the table
  holds the standard rate only.

### Fixed

- **`examples/scout-adapter.ts`: the warning no longer calls every refused
  structured call a safety call.** Scout's kernel also runs a feedback-intent
  call on the structured model; a user over their cap had it refused, and the
  example warned that a safety check had been skipped and told the host to
  exempt it. The warning now says what it knows. Example only; nothing in the
  published package changed.

## 0.23.0

Three additions for a caller with its own request plumbing, each found while
putting a chat runtime behind the gateway. **No breaking change, and nothing
changes until you use them.**

### Added

- **Calls a per-user limit must never refuse:
  `GatewayConfig.userLimits.exemptSlugs`.** A call to a listed slug skips the
  rate limiter (it is neither checked nor counted) and the per-user or
  anonymous daily cap, on every method that takes a slug, `submitBatch`
  included. It is for calls made about a user rather than for them: before
  this, the cap that refused a user's chat also refused the crisis classifier
  reading their message, and a caller that fails open on a refusal lost the
  check without noticing. The app-wide circuit breaker, the per-org cap, run
  limits, guardrails and ZDR still apply, and the call is ledgered under the
  user as before. The exemption lives in config, not on the call or the prompt
  row. `describePolicy()` reports the slugs (`userLimitExemptSlugs`, and a
  finding), and the rendered report lists them under the spend limits.
- **A public prompt read: `gateway.getPrompt(slug, { orgId })`.** Returns the
  prompt a call to the slug would be given, by the same rules the governed
  calls use: the stored row wins, the code default is the fallback (and is
  seeded), and a row missing a required placeholder falls back to the default
  body. Undefined when the slug has no row and no default. For `streamText`
  and `generateText` callers, who assemble their own system prompt and so had
  to read the `PromptStore` directly and re-implement the fallback. New
  exported type `ResolvedPrompt`.
- **A caller-supplied trace id: `traceId` on `runStructured`, `runText`,
  `streamStructured`, `streamText`, `generateText` and `embed`.** Used in
  place of the generated one on every usage row the call writes, and returned
  as before. A non-empty string of at most 200 characters, not checked for
  uniqueness. It does not group calls: that is still a run.

- **`examples/scout-adapter.ts`: a chat runtime's model seam on the gateway.**
  The host adapter between Scout (the `pointer-ai` chat runtime, which declares
  its pipeline structurally and never imports one) and a `Gateway`. The chat
  turn runs on `streamText`, titles and summaries on `generateText`, the safety
  classifiers on `runStructured`, and prompts are read with
  `gateway.getPrompt`. One chat turn is one governed run whose id is Scout's
  trace id, so a turn's rows share a `runId` and one optional budget covers
  all of them. Every refusal (`SpendCapError`, `RateLimitError`,
  `GuardrailError`, `RunLimitError`, a run stopped inside the tool loop) is
  reported to Scout as the reason it shows the user, and the stream never
  throws. It warns, once per slug, when a safety call is refused by a per-user
  limit, since only the gateway's config can exempt it. It is useful beyond
  Scout as a worked answer to "my app defines its own model interface; how do
  I put the gateway behind it". `examples/` is not part of the published
  package.
- The example has tests (`examples/scout-adapter.test.ts`), run by `npm test`
  and typechecked by `npm run typecheck:examples`. `vitest` now includes
  `examples/**/*.test.ts` and resolves `llm-governance-gateway` to the source
  for them.

### Pricing

- **Every built-in rate was re-checked against the vendor price pages on
  2026-12-30.** The eight rates for models still on sale had not moved, and
  each row's `asOf` is now 2026-12-30.
- **Three rows are removed, because the vendor has shut the model down** and
  no longer publishes a price to check against: `gemini-2.5-pro` and
  `gemini-2.5-flash` (shut down 2026-12-01) and `gpt-4.1-nano` (shut down
  2026-10-23). A call that still names one is costed at the fallback rate
  ($3 / $15 per million tokens unless you set `fallbackPricing`), and
  `describePolicy()` reports the model as unpriced. Register your own rate
  with `providers.pricing` if you need a different figure.

### Known issue: three built-in tier defaults name retired or retiring models

Not changed in this release, because a tier change moves every adopter who
relies on the built-in tiers and the replacements are a choice to make
deliberately. Set `ProviderConfig.tiers` if you use these:

- **`google` power tier, `gemini-2.5-pro`.** Shut down 2026-12-01. Google
  routes the id to a different model, so calls still succeed but do not run
  on the model named, and the id is now unpriced (see above).
- **`openai` power and fast tiers, `gpt-4.1` and `gpt-4.1-mini`.** OpenAI
  lists both as deprecated with a shutdown date of 2027-01-14. After that
  date a call on either tier fails and falls over to the next link in the
  chain, if there is one.

## 0.22.0

The slug names the model: a prompt row can pin the model its slug runs on.
**No breaking change, and nothing changes until you opt in** with
`slugPinWins` or `zdr.slugs`. The reference Drizzle adapters write one new
nullable column, so adopters who manage their own migrations should apply the
SQL under Migration; `ensureTables()` does it on SQLite.

### Added

- **The slug names the model: `GatewayConfig.slugPinWins`.** Off by default,
  and off means model resolution is exactly what it was. On, a slug whose
  prompt row (or code default) pins a model is routed by that pin, ahead of
  the admin pin, the task and the chain: `tierModels[tier]` when the row has
  `tierModels` and the call passed a tier, otherwise `modelHint`, otherwise
  the power model; then the row's `fallbackModels` in order; then the
  configured chain. It applies to `runStructured`, `runText`,
  `streamStructured`, `streamText`, `generateText`, and to `submitBatch` when
  no `model` is passed. `streamText` and `generateText`, which take a
  caller-assembled prompt, read the slug's row for its model. A slug that
  pins nothing resolves as before. Answers #49. Design:
  docs/design/model-naming.md.
- **`StoredPrompt.tierModels` and `StoredPrompt.fallbackModels`**, also on
  `PromptDefault`. Read only with `slugPinWins`. A stored row that leaves
  either unset inherits the code default's.
- **`GatewayConfig.zdr.slugs`: a ZDR lock set in code.** A slug listed there
  is ZDR-required on every call, whatever the call or its task says, on every
  method that takes a slug including batch. Independent of `slugPinWins`. On
  a pinned, locked slug the call throws `ZdrViolationError` when none of the
  slug's own models is eligible, instead of running on the chain.
- **`UsageEntry.routedBy`**: which layer of resolution chose a row's model
  (`"slug"`, `"slug-fallback"`, `"admin-pin"`, `"task-override"`,
  `"task-default"`, `"chain"`, `"default"`). Written only with `slugPinWins`,
  on the rows of a model call. The `RoutedBy` and `SlugTierModels` types are
  exported.
- The policy report shows `routing.slugPinWins` and `zdrLockedSlugs`.
- `ProviderRegistry.resolveSlugModel()`.

### Changed

- `SubmitBatchOptions.model` is marked deprecated in its doc comment. It still
  works and still wins when set.

### Migration

One nullable column on the usage table, for the reference Drizzle adapters.
No backfill. A custom `UsageStore` that ignores unknown fields needs no change.
`ensureTables()` (SQLite quick-start) adds it.

```sql
ALTER TABLE ai_usage_log ADD COLUMN routed_by TEXT;
```

## 0.21.0

Two additions: the governed tool loop for callers that do not stream, and a
report of what a gateway is configured to enforce. **No breaking change and no
schema change.** Nothing changes for existing calls; `streamText` behaves as it
did.

### Added

- **`gateway.generateText()`: the governed tool loop without a stream.** For
  an agent nobody is watching. It takes what `streamText` takes and resolves
  with the text, tool calls, tool results, usage, trace id, `runStopped` and
  `toolDenials`. It is the same loop as `streamText`, buffered, so a run's
  budget, a tool policy and the guardrail hooks behave identically and write
  the same ledger rows. Two differences, because no partial text was shown to
  anyone: a link that fails after producing text but before a tool has run is
  failed over (`failovers[].hadPartialOutput` is `true`, and its row carries
  the estimated spend), and a turn that fails after a tool has run rejects
  with the error instead of resolving with a notice, with its spend ledgered
  on a row marked `degraded`. It reads the provider's streaming endpoint.
  `GenerateTextOptions` and `GenerateTextResult` are exported. Design:
  docs/design/run-governance.md.

- **`llm-gateway policy <module>` and `gateway.describePolicy()`: what a
  deployment is configured to enforce.** The command loads the module that
  exports your `Gateway` and prints a markdown report: the daily spend limits
  and their mode, which guardrail hooks exist and whether they fail open, the
  model chain behind each task with every model's ZDR and pricing status, the
  tool policy, where the ledger and cache live and whether snapshots are
  encrypted, and the timeouts. It opens with findings, the settings a reviewer
  should look at: observe mode, a limit that is off, hooks that fail open,
  plaintext snapshots, a ZDR task with models that are not ZDR-asserted, a
  model with no pricing or stale pricing, in-memory stores. `--json` prints
  the data, `--org` resolves for one tenant. It calls no provider and prints
  no API key and no endpoint URL. `describePolicy()` returns the same data
  from code and `renderPolicyMarkdown()` renders it; the `PolicyReport` types
  are exported. `ProviderRegistry.describe()` and `TaskRouter.describe()` are
  the read-only accessors behind it.

### Tests

- **CI now fails when coverage drops below a floor**: 86% statements, 79%
  branches, 87% functions, 87% lines, about one point under where the suite
  stands. Set in `vitest.config.ts`; `npm run test:coverage` enforces it.

## 0.20.0

The usage table's indexes, declared where drizzle-kit can see them. **No API
change.** A minor version because your next `drizzle-kit generate` emits three
new `CREATE INDEX` statements: read Migration below before you apply it. A
SQLite database set up with `ensureTables()` needs nothing.

### Changed

- **The usage table definitions now declare their indexes, on Postgres and on
  SQLite.** `aiUsageLog` carried none in either adapter, so a schema migrated
  from it with drizzle-kit had none, and every spend sum scanned the whole
  ledger. A governed call makes two of those sums by default before it runs
  (three with an org cap). Both tables now declare the three indexes
  `ensureTables()` has always created on SQLite, under the same names:
  `idx_ai_usage_spend`, `idx_ai_usage_spend_org` and `idx_ai_usage_run`.
  Measured on Postgres 16 with a 1,000,000-row ledger (about 1 GB, 30 days):
  the global and per-user sums went from 415 ms and 291 ms to 5 ms and 1 ms,
  and reading one run's rows from 274 ms to under 1 ms. The indexes take about
  95 MB at that size. No API change. A SQLite database set up with
  `ensureTables()` already has all three and needs nothing.

### Migration

For schemas migrated with drizzle-kit or by hand, on either database. Your
next `drizzle-kit generate` emits these, and you can run them by hand instead:

```sql
CREATE INDEX idx_ai_usage_spend     ON ai_usage_log (created_at, cache_hit, user_id);
CREATE INDEX idx_ai_usage_spend_org ON ai_usage_log (created_at, cache_hit, org_id);
CREATE INDEX idx_ai_usage_run       ON ai_usage_log (run_id, step_index);
```

- If an index of the same name already exists, the generated migration fails
  on it as a duplicate (drizzle-kit writes no `IF NOT EXISTS`). That is the
  case for `idx_ai_usage_run` if you created it from the 0.18.0 notes, and for
  all three on a SQLite database that has ever run `ensureTables()`. Delete
  those statements from the generated file.
- On a large live Postgres table, a plain `CREATE INDEX` blocks writes while
  it builds. Build the indexes by hand with `CREATE INDEX CONCURRENTLY`, which
  cannot run inside a migration's transaction, and delete all three statements
  from the generated file.
- Nothing breaks if you skip this. The adapters run without the indexes, as
  they did before, only slower.

## 0.19.1

A fix for the Postgres adapter. **No API change and no schema change.** If you
use `DrizzlePgUsageStore`, upgrade: before this release one NUL byte in a
prompt lost the ledger row for a call that had already been paid for. SQLite
and custom stores are unaffected.

### Fixed

- **Postgres: a NUL byte in a prompt or an output no longer loses the ledger
  row.** Postgres cannot store U+0000 in `text` or `jsonb`, and `jsonb` also
  rejects an unpaired surrogate. `DrizzlePgUsageStore.logUsage` used to pass
  them through, so the insert threw after the model call had been paid for:
  the caller got a database error and the spend went unrecorded. Text
  extracted from PDFs and scans does carry NUL bytes. The adapter now replaces
  each such character with U+FFFD in `input_text`, `output_text`, `metadata`
  and `guardrails`, and writes the row. Values without them are passed through
  untouched. SQLite stores both characters and is unchanged.

### Tests

- **The Postgres adapter is tested against real Postgres**, which it was not
  before. `src/drizzle-pg.test.ts` runs on PGlite (Postgres in WASM, in
  process) wherever `npm test` runs, and again through node-postgres against a
  server when `PG_TEST_URL` is set, which CI does. It covers the governed-call
  lifecycle, spend sums and their window boundary, org scoping, `jsonb`
  round-trips, run lineage, a governed tool loop, concurrent writes, a
  non-UTC session time zone, and the hand-migration list now in the adapter's
  header, checked against the exported table definitions.

## 0.19.0

Governance inside the agent loop: a run's budget now stops a `streamText` tool
loop between steps, and tool calls can be priced, capped, guarded and ledgered.

**No breaking API changes from 0.18.0 and no schema change.** Tool governance
is off unless `toolPolicy` or `guardrails.tool` is configured. Two things to
check if you adopted `run` in 0.18.0: a `streamText` turn with tool steps now
writes one ledger row per completed tool step instead of one row per turn
(see Changed), and an exhaustive `switch` over `GuardrailRecord.hook` needs a
`"tool"` arm.

### Added

- **A run's budget now stops a `streamText` tool loop.** When the call carries
  a run with a budget and you pass `stopWhen`, a budget condition joins your
  stop conditions. After each inner step it prices the turn so far and stops
  the loop once the run, or an ancestor, is at its budget, instead of at the
  run's next governed call. `result` still resolves with the text and tool
  results produced; the new optional `StreamTextOutcome.runStopped`
  (`{ limit: "budget", runId }`) says the loop was cut, a spend-cap event
  records it, and the run's next call is refused. `caps.mode: "observe"`
  records without stopping.
- **`GovernedRun.exhausted(pendingCents)`** takes spend that has happened but
  is not in the ledger yet.
- **Governed tool calls: `GatewayConfig.toolPolicy` and `guardrails.tool`.**
  Per tool name, a policy sets `costCents` (fixed, or a function of the
  arguments), `maxCalls` and `maxCents`, counted per run or per call. With a
  policy or a tool hook configured, every tool call a `streamText` loop
  executes is checked against its caps and against what the run can afford,
  passed through `guardrails.tool` (allow, rewrite the arguments via the new
  `input` field on a transform verdict, or block), and ledgered on a row of
  its own: `provider: "tool"`, the tool's name as `model`, the policy price,
  arguments and result. The price is ordinary ledger spend, so it counts
  against the run's budget, the in-loop budget stop and the daily caps. A
  denied call does not fail the turn: the model is told and the loop goes on,
  and the new optional `StreamTextOutcome.toolDenials` lists what was denied.
  `gateway.preflightTools()` throws at startup for a tool the policy forgot.
  `ToolDeniedError`, `ToolPolicy`, `ToolDenial`, `ToolDenialReason` and
  `ToolGuardrailContext` are exported. **Off unless configured**: with neither
  `toolPolicy` nor `guardrails.tool` set, tools run as before and write no
  rows. Design: docs/design/run-governance.md, step 3.
- `GuardrailRecord.hook` gains `"tool"`; an exhaustive `switch` over
  `"pre" | "post"` needs a new arm. `RunSnapshot` gains optional `tools`
  (per-tool counters), so tool caps survive a resumed run.

### Changed

- **With a run, a `streamText` turn writes one row per completed tool step.**
  Each is ledgered as soon as the step finishes, tagged `metadata.innerStep`;
  the closing row carries only what is left, tagged `metadata.innerSteps`.
  Tokens, cost and tool-call counts are each ledgered once, so sums over the
  turn's rows equal `result.usage`. A turn killed mid-loop keeps the audit
  trail of what it had spent. A call with no run still writes exactly one
  row, and a run call with no tool step writes one row with no new keys.
  This only affects callers who adopted `run` in 0.18.0 and count rows per
  turn. No schema change.

## 0.18.0

Governed runs: a dollar budget and a step ceiling across the calls of one
agent turn, with every ledger row the turn writes tied to one run id.

**No breaking API changes from 0.17.1.** A call that carries no `run` behaves
and ledgers exactly as before. The reference Drizzle adapters write four new
nullable columns, so adopters who manage their own migrations must apply the
SQL under Migration before upgrading; `ensureTables()` does it on SQLite.

### Added

- **Governed runs: `gateway.startRun({ budgetCents, maxSteps, parent })`.**
  Pass the returned run as `run` to `runStructured`, `runText`,
  `streamStructured`, `streamText` or `embed`, and each call becomes one step
  of the run. The run's rows share a `runId` in the ledger, their spend counts
  against the budget, and the step ceiling bounds how many there are. A call
  past either limit throws the new `RunLimitError` before any provider is
  contacted. Child runs (`parent`) count against their ancestors' budgets.
  `run.snapshot()` and `gateway.resumeRun()` carry a run across processes.
  `GovernedRun`, `RunSnapshot` and `StartRunOptions` are exported. Design:
  docs/design/run-governance.md.
- **Run lineage on the ledger.** `UsageEntry` gains optional `runId`,
  `stepIndex` and `parentRunId`; `SpendCapEvent` gains optional `runId`. Set
  on every row a step writes (final, cache hit, guardrail block, failed link,
  judge) and absent, not null, on rows written outside a run. A run budget
  breach is a spend-cap event with the run id and a `run:` route prefix;
  `caps.mode: "observe"` records it without throwing. A step-ceiling refusal
  is always enforced and writes a zero-token row (`provider: "run"`,
  `model: "step-limit"`).

### Migration

Nullable columns on two tables, and one index. No backfill. A call that
carries no run behaves and ledgers exactly as before, and a custom
`UsageStore` that ignores unknown fields needs no change.

```sql
ALTER TABLE ai_usage_log     ADD COLUMN run_id TEXT;
ALTER TABLE ai_usage_log     ADD COLUMN step_index INTEGER;
ALTER TABLE ai_usage_log     ADD COLUMN parent_run_id TEXT;
ALTER TABLE spend_cap_events ADD COLUMN run_id TEXT;
CREATE INDEX idx_ai_usage_run ON ai_usage_log (run_id, step_index);
```

`ensureTables()` (SQLite quick-start) applies these automatically.

### Known limits

- The budget is checked before each call, so a run can overshoot by at most
  one step.
- One `streamText` call is one step however many tool-loop steps the AI SDK
  takes inside it. Its row totals their usage, so the run's spend is right,
  but nothing stops the loop mid-turn yet.
- `submitBatch`, `reconcileBatch` and `runPromptTest` take no run.

### Changed

- The strategic roadmap (docs/strategy/roadmap-2026-2027.md) is corrected
  against `main` at 0.17.1: it was written from a stale checkout and listed
  `streamText`, the retry predicate and the #49 decision as open. The planned
  `runAgent()` method is dropped in favor of run governance on `streamText`.

## 0.17.1

- `streamText`: a caller abort now rejects `result` with the caller's own
  reason, even when it is not an `Error` (it was replaced by a generic error).
- `UsageEntry.aborted` (optional): `true` on the row a caller-aborted
  `streamText` turn writes, whose token counts are estimates. Stores that
  ignore unknown fields need no change.
- Doc fixes: `textStream` does throw on a caller abort; why `streamText` sets
  `maxRetries: 0` and `streamStructured` does not. (#78)

## 0.17.0

Streaming chat with tools, native Anthropic streaming, and the fixes and
decisions behind every issue open at the start of the day.

**No breaking API changes from 0.16.0.** New features are new methods or
opt-in flags. Three changes apply without opting in, so read them before
upgrading:

- Guardrail hooks now run on every path and on cache hits, not only
  `runStructured` (Changed).
- Four built-in prices were wrong and are corrected, Opus by a factor of
  three, so spend-cap totals move (Fixed).
- Native `runText` puts a newline between text blocks separated by a web
  search (Fixed, #16).

### Changed

- **Guardrail hooks now run on every path: `runText`, `streamStructured`,
  `submitBatch` (pre, per item) and `reconcileBatch` (post, per item), and on
  cache hits.** 0.16.0 ran them on `runStructured` only. The cause was
  structural: each path carried its own copy of the front door (rate limit →
  caps → cache → prompt), so a hook added to one was not on the others. The
  three unary/stream paths now share one `frontDoor` and one post-verdict
  implementation. Contracts per path are in the README's guardrail section
  and docs/design/guardrail-hooks.md. Behavior with no hooks configured is
  unchanged, with two ledger-shape notes: cache-hit rows now carry an
  explicit `guardrails: null` instead of omitting the field, and
  `runStructured` cache-hit rows now carry `zdrEnforced` like `runText`'s
  already did.
- **Cache hits run the hooks.** The pre hook runs on the rendered prompt
  before the cache read, so a policy added today applies to prompts cached
  earlier and a per-caller policy cannot be bypassed by a shared entry. When
  a pre hook is configured, a hit loads the prompt before the read (free when
  `invalidateCacheOnPromptChange` already prefetches it). The post hook runs
  on the cached value with `provider: "cache"`; a transform is returned but
  not written back.
- **`SubmitBatchResult.blocked`** lists items the pre hook excluded.
  **`BatchItemResult.reason`** gains `"guardrail"`; an exhaustive `switch`
  over the old four reasons needs a new arm.
- **Admin pin shadowing a task warns once per task (#57).** A call that names
  a `task` while `ModelConfigStore.getOverride()` returns a pin was silently
  routed to the pin, `TaskOverrideStore` entries included. The precedence is
  unchanged and documented; the silence is gone.

### Fixed

- **Four built-in rates were wrong, re-checked 2026-10-28 against the vendor
  price pages.** Claude Opus 4.8 was priced at $15/$75 per MTok; it is $5/$25,
  so every Opus call was ledgered at three times its real cost. Claude Haiku
  4.5 was $0.80/$4; it is $1/$5. Gemini 2.5 Pro output was $5; it is $10
  (prompts up to 200k tokens). Gemini 2.5 Flash was $0.15/$0.60; it is
  $0.30/$2.50. The other seven rows were correct. Spend caps enforced against
  the old table under-counted Haiku and both Gemini models and over-counted
  Opus; sums in `ai_usage_log` written before this release carry the old
  estimates. Every row's `asOf` is now 2026-10-28.
- **Native Anthropic `runText` glued text blocks together across tool calls
  (#16).** A web-search answer like "Let me search." → search →
  "Paris is…" came back as "Let me search.Paris is…". Text blocks separated
  by a non-text block now join with `"\n"`. Adjacent text blocks, which is how
  citations split one sentence, still join with nothing between them.

Repository hygiene. Nothing else here changes runtime behavior.

### Added

- **`tasks.overridesBeatPin` (#57).** A `ModelConfigStore` pin used to skip
  the task layer entirely, so a `TaskOverrideStore` entry was never read while
  any pin existed (the gateway only warned). Set `overridesBeatPin: true` and a
  task with an entry in the store outranks the pin on every run path,
  `streamText` included. Code defaults still lose to the pin. Off by default:
  with it unset, resolution is unchanged and the task store is not read for
  pinned calls.
- **`GatewayConfig.isRetryable` (#15).** Replaces the built-in transient-error
  predicate (HTTP 429 and 5xx) on every path: same-link retries, chain
  advance, and stream failover. Compose with the exported `isRetryable` to
  widen it, for example to retry network errors that carry no status, without
  an outer wrapper. Caller aborts and attempt timeouts are decided first, so a
  predicate never turns them into retries. Unset, behavior is unchanged.
- **Native Anthropic streaming (#14, NewsHound half).** `streamText` takes
  `anthropic: { webSearch, thinking, cacheSystem }` and streams Anthropic links
  natively through `GatewayConfig.anthropic`, with the same failover/degrade
  contract and web searches and cache tokens on the ledger row (text messages
  only; not combinable with `tools`). `runText({ anthropic: { stream: true } })`
  uses the streaming transport for long completions the Anthropic SDK refuses
  to send non-streaming. A BYO `AnthropicMessagesClient` must support
  `create({ ...params, stream: true })` to use either.
- **`streamText` (#14, Scout half).** A governed text stream with tool calling:
  `tools` and `stopWhen` pass through to the AI SDK, and `result` resolves after
  the ledger row with text, tool calls/results, usage across all steps and a
  `degraded` flag. It fails over only before the point of no return (the first
  text delta or tool call); after that it appends a notice instead of
  restarting. No cache, no judge. `UsageEntry` gains an optional `degraded`.
  Native Anthropic streaming is still open on #14.

- **`ModelPricing.asOf`** — optional ISO date a rate was last checked.
  Every built-in rate now carries one, `ProviderRegistry.pricingAsOf()`
  reads it back, and a monthly `Pricing staleness` workflow fails when the
  newest built-in date is more than a quarter old. It is a scheduled job
  rather than a test so that the calendar never turns an unrelated PR red.
  `npm run pricing:check` runs it locally.
- **Biome** for lint and format (`npm run check`, `lint`, `format`), run
  first in CI and in `prepublishOnly`. One mechanical format commit; the
  five lint errors it surfaced were fixed with types, not suppressions.
- **Coverage summary in CI** via `@vitest/coverage-v8` (`npm run
  test:coverage`). No threshold yet; the baseline is 83.6% statements.
- **Examples typecheck in CI** (`npm run typecheck:examples`), with
  `examples/_types/app-stubs.d.ts` standing in for the app-side modules.

### Changed

- README: a table of contents, a short comparison against LiteLLM, Portkey,
  Helicone and the AI SDK, and the Status section now points at the
  control-plane package spec instead of the admin-UI sketch it supersedes.
  ROADMAP's open admin line says the same.
- `SECURITY.md` is a real policy instead of GitHub's unfilled template.

### Removed

- A stray `llm-governance-gateway-0.6.0.tgz` committed with 0.7.0. `*.tgz`
  is now ignored.

## 0.16.0

Pluggable guardrail hooks, the roadmap item that was waiting on adopter
demand, and a TypeScript port of the TrustGate confidence and routing math
that had only ever existed in Python. The demand came from the second
component: it had no TypeScript home, and a post hook is the natural one.

### Added

- **`GatewayConfig.guardrails`** — `pre` and `post` hooks run on every
  `runStructured` call, in the request path. A verdict is `allow`,
  `transform` (replace the prompt or the output) or `block` (throws the new
  `GuardrailError`, which carries the hook, the reason, the hook's `detail`
  and, for a post block, the generated object). Hooks run in mock mode too.
- **Verdicts are ledgered.** `UsageEntry.guardrails` carries one record per
  hook that ran (action, reason, detail, error, `failOpen`, duration). A pre
  block writes a zero-token row (`provider: "guardrail", model: "pre"`); a
  post block writes the row with the spent tokens before throwing.
- **Declared failure policy.** A throwing hook blocks the call by default.
  `guardrails.failOpen: true` lets it through and records the error and the
  open gate on the row, so the choice is visible later, not inferred.
- **`trustGatePostGuardrail`** and its parts (`groundFields`, `groundValue`,
  `checkBusinessRules`, `computeConfidence`, `routeToHitl`): source grounding,
  business rules, the weighted confidence blend and per-document-type HITL
  routing with risk and stake adjustments. The confidence math is numerically
  identical to the Python original for the cases in `src/trustgate.test.ts`.
  `onRoute: "allow"` is a calibration mode that ledgers routed decisions
  without blocking.

### Changed

- **HITL default adjustments differ from the Python original on purpose.**
  The original's defaults lower the threshold for HIGH risk (-0.15) and for
  values over 10,000 (-0.10), so a high-stakes item needs LESS confidence to
  skip review. This package raises the bar instead (+0.10 and +0.10).
  `ORIGINAL_ADJUSTMENTS` exports the old numbers; the parity tests use them.

### Migration

One nullable column on the usage table. Rows written before 0.16.0 and rows
from calls with no hooks configured both read NULL.

```sql
ALTER TABLE ai_usage_log ADD COLUMN guardrails TEXT;   -- jsonb on pg
```

`ensureTables()` (SQLite quick-start) adds it automatically.

### Known limits

- Hooks apply to `runStructured` only; `streamStructured`, `batch` and
  `runText` are unchanged. Cache hits do not run hooks.
- The default grounder is lexical (substring with numeric normalization and a
  metadata fallback). It catches fabricated values and misses paraphrase.
  `grounder` is the slot for an embedding or NLI check.

## 0.15.0

A bug fix and, after the adopter who reported it read the fix and pushed
back, the opt-in escape hatch they asked for. Both from CareerPointers, the
same adopter as 0.14.0; the bug was caught via production Sentry monitoring
on a staging deployment.

Minor rather than patch because of the `Added` section: the fix alone shipped
as 0.14.1 in an earlier revision of this change, which was never published.

### Added

- **`ProviderConfig.throwOnInvalidModelHint`** — throw
  `InvalidModelHintError` instead of dropping a `modelHint` that does not
  resolve to a usable model id.

  Off by default; with it unset nothing changes. The default behavior is to
  warn once and fall through to the admin's pinned model or the configured
  default, which is graceful and also silent: the call runs a DIFFERENT model
  than the prompt asked for, and neither the response nor the usage row says
  so.

  That is a bad trade for a deployment whose hint vocabulary is a small,
  controlled set. CareerPointers' is two static values they own, and their
  staging deployment already carries an admin pin row — so "falls through"
  concretely meant every tier-labelled prompt quietly running the pinned
  model. They would rather fail loud. Deployments that prefer the graceful
  degradation keep it by doing nothing.

  Same shape as `requireExplicitDefault`: warn by default, throw only when an
  adopter opts in. Applies at both `modelHint` resolution sites in
  `runStructured` — the admin-override branch and the no-chain default
  branch. An ABSENT `modelHint` is not an invalid one and never throws,
  whatever the flag says.

  `InvalidModelHintError` is exported from the package root and carries
  `hint` (as written, before parsing) and `provider` (what it was checked
  against).

### Fixed

- **A prompt's `modelHint` could reach the provider API as a literal model
  id even when it was not one.** `modelHint` is documented (see
  `promptFingerprint`) as a per-prompt model override, but it comes from an
  admin-editable text column with nothing enforcing that an edit actually put
  a real model id in it rather than, say, a cost-tier label. CareerPointers
  seeds every prompt's `modelHint` with the literal string `"standard"` (a
  cost tier in their own vocabulary, not a model id); whenever a call fell
  through to the Gateway's admin-override or no-chain default-resolution
  branch, that string was forwarded to `resolveDefault` unchanged and sent to
  Anthropic as the model, which 404'd (`AI_APICallError: model: standard`).

  Both branches now resolve `modelHint` through a new
  `ProviderRegistry.resolveModelHint(hint, provider?)` (exported alongside
  `knownModels`) before trusting it as a literal id. A hint that does not
  resolve is dropped — with a console warning naming it, once per distinct
  (provider, hint) pair — and the call falls through to the admin's pinned
  model or the configured default instead.

  **What is rejected is deliberately narrow.** Dropping a hint is not free:
  the call then runs a *different* model than the prompt asked for, and
  unlike a 404 nothing downstream can tell that it happened. Validating
  against `knownModels` — a best-effort list of built-in tiers plus pricing
  keys matching a hardcoded `claude`/`gemini`/`gpt` prefix — would have made
  that the common case, silently downgrading `o4-mini` (registered pricing,
  no matching prefix), an adopter's own configured tier model, and every
  model released after the installed version. So a hint is rejected only
  when it is positively wrong:

  - it cannot be a model id at all — a bare word with no digit or separator,
    which is what a cost-tier label looks like (`"standard"`, `"economy"`,
    `"premium"`, and the library's own `"fast"`/`"power"`/`"judge"`); or
  - it belongs to a *different* provider than the one the call will reach,
    by id prefix (`"gpt-4.1-mini"` on an anthropic-default deployment).

  Anything else — a known id, a configured tier model, an unrecognised id
  that still looks like one — passes through and fails loudly upstream if it
  is wrong, exactly as in 0.14.0.

  Three details follow from validating against *the provider the model will
  actually be paired with*, rather than against whichever provider happens to
  know the id:

  - The provider is the one the call resolves to — an explicit
    `providerOverride`/admin pin when there is one, otherwise the configured
    default. Aggregator/proxy providers (openrouter/venice/together/
    huggingface) accept arbitrary upstream model strings by design, so a hint
    headed to one passes through unchecked whether it got there by override
    or by being the deployment's default.
  - A scheme-prefixed hint (`"openai:gpt-4.1"` — the form the README
    documents for every other model-id field) is parsed, and supplies its own
    provider. It may change the model *within* a provider a call is already
    pinned to, but it may not move the call to another provider: a prefix
    that disagrees with an admin pin or a `providerOverride` is rejected
    rather than silently obeyed. A colon that is not a provider namespace
    (OpenRouter's `":free"`/`":beta"` variants) is left alone.
  - A `providerOverride` is only ever sent to `resolveDefault` together with
    a model for it. `resolveDefault` fills an absent model from
    `defaultModel`, so passing a provider on its own would pair, say,
    `providerOverride: "openai"` with a configured default of
    `claude-sonnet-4-6` — a guaranteed 404, and the same class of bug as the
    tier label. A row whose hint is dropped resolves the configured default
    *pair*, exactly as it did when `modelHint` was absent in 0.14.0.

  One behavior change worth calling out: in the admin-override branch, an
  invalid `modelHint` no longer silently overrides the admin's own pinned
  model — the admin's pin now wins, matching what "admin override" is
  supposed to mean. A *valid* `modelHint` (a real model id for the pinned
  provider) still wins over the pin, unchanged from 0.14.0.

## 0.14.0

One SPI addition, from the first adopter with a pre-existing AI subsystem
(CareerPointers, #47).

**No breaking changes from 0.13.0.** The new parameter is optional and
trailing, so a store that ignores it behaves exactly as before — including
the default resolution order, where an admin pin still always wins.

### Added

- **`ModelConfigStore.getOverride(orgId?, tier?)` now receives the call's
  tier.** The call's own `RunStructuredOptions.tier`/`RunTextOptions.tier`
  (`"fast" | "power"`) is threaded to the store at all three resolution sites
  — `runStructured`, `streamStructured` and `runText`.

  The gateway makes **no policy decision** with it. It passes the tier through
  so a store *can* decide the pin should not apply: an adopter that needs "an
  explicit tier always beats the admin pin" — an admin may choose the provider
  but must never silently downgrade a caller's requested capability —
  implements that by returning `null` when `tier` is set, falling through to
  task and chain resolution. That safety floor was not expressible before,
  because the store could not see the tier.

  Additive and trailing, the same convention `orgId` already established: a
  zero-, one-, or two-parameter `getOverride` all remain valid implementations
  under TypeScript's structural typing, and there is a test pinning the
  zero-parameter case.

### Documented

- The README now points at
  [`docs/integration/adopting-the-gateway.md`](./docs/integration/adopting-the-gateway.md)
  from the top of Quickstart — the playbook for an app that already has its
  own retry loop, usage table and model constants. `README.md` ships in the
  tarball and `docs/` does not, so before this an adopter installing from npm
  had no pointer to it.

### Also in this release

Dev-dependency bumps only, none of which reach the published package: hono
4.12.34 → 4.13.5 (three security advisories — none reachable from this
library's own code, which imports only `Hono` and uses no cache middleware,
`parseBody` or `toSSG`), plus two grouped Dependabot updates.

## 0.13.0

One fix, opt-in: a published prompt edit now reaches production.

**No breaking changes from 0.12.0.** The new behaviour is off unless you set
`invalidateCacheOnPromptChange: true`, and with it off the cache keys are
byte-identical to 0.12.0's — upgrading does not cold-start anyone's cache.

### Fixed

- **Editing a prompt had no effect on anything already cached.** `cacheKey()`
  was built from the slug, the caller's `cacheParts` and the optional `orgId` —
  never from the prompt itself. The cache is also read *before* `loadPrompt`, to
  save a store round-trip on a hit. So publishing a new body changed the answer
  only for inputs nobody had asked yet; every cached input kept serving the old
  version until the 24h TTL expired.

  Nothing reported a problem: the admin saw a successful publish and the
  gateway saw a cache hit. This is the prerequisite the shared control plane's
  prompt-editing surface was blocked on — an editor that silently does not take
  effect is worse than no editor.

  Set `invalidateCacheOnPromptChange: true` and the resolved prompt is loaded
  before the cache read, and its fingerprint is appended to the key, so an edit
  invalidates exactly the entries it affects and nothing else.

  It is **opt-in rather than default** because scoping the key to the prompt
  means loading the prompt on every request, including hits — giving up the
  round-trip saving that the current ordering exists to preserve. That is a real
  cost on a cache-heavy workload, and not one to impose on an adopter who edits
  prompts by deploying code.

### Added

- **`GatewayConfig.invalidateCacheOnPromptChange`** (default `false`).

- **`promptFingerprint(cfg)`** — exported, so a caller that computes keys itself
  stays consistent with the gateway. A short hash over the prompt body,
  `modelHint`, `providerOverride` and `temperature`.

  A *fingerprint* rather than a `StoredPrompt.version` field: a version is
  correct only for as long as every writer remembers to bump it, and a store
  that forgets silently reintroduces this exact bug. A hash cannot go stale, it
  needs no SPI change so every hand-written `PromptStore` works unchanged, and
  it covers `modelHint` too — repointing a prompt at a different model changes
  the answer and must invalidate.

- **`cacheKey()` takes an optional fourth `promptFp`.** Omitted, the key is the
  pre-0.13 shape exactly; supplied, it appends `:p<fp>`.

## 0.12.0

One fix, reported by two independent adoptions (#9, and #28 item 3).

**No breaking changes from 0.11.0.**

### Fixed

- **Pricing accepts prefixed model ids.** Everything else in the library takes a
  scheme-prefixed id — `tasks.defaults`, `ChainLinkConfig.model`, `judge.model`.
  Pricing alone keys on the **bare** id, because that is what a chain link
  carries, and nothing said so.

  An adopter following the convention the README teaches registered
  `"openai:gpt-4.1"`, lookups happened under `"gpt-4.1"`, nothing matched, and
  every call for that model was priced at the fallback estimate rather than the
  real rate. `addPricing`, `hasPricing`, `ProviderConfig.pricing` and the lookup
  now normalise through `parseModelId`, so **both forms work**.

  Only a *recognised provider prefix* is stripped: OpenRouter's `:free`/`:beta`
  variants and slash-scoped vendor ids keep their shape.

- **The missing-pricing warning fires once per model, not once per call**, and
  names the prefixed-key mistake that causes it. The old per-call warning sat on
  a hot path, which in production means drowned out or switched off.

### Added

- **`registry.assertPricingComplete(ids)`** and **`registry.missingPricing(ids)`**
  — a startup or CI preflight. `assertPricingComplete` throws listing everything
  unpriced.

  There is deliberately **no** strict mode inside the cost calculation itself.
  `estimateCostCents` runs inline in the `estimatedCostCents` field of the
  usage-row payload, so throwing there would lose the ledger row for a call that
  already spent money — a wrong cost traded for no record at all. The preflight
  fails at boot, before anything is billed.

### Documented

- The bare-vs-prefixed contract on `ProviderConfig.pricing` and on
  `UsageEntry.provider`/`model` (usage rows keep the split and never rejoin it),
  plus a README section.

## 0.11.0

Two SPI shape gaps closed before a 1.0 freeze would make them expensive to
fix. Both were reported by adopters and independently confirmed by a second
integration (#28).

**No breaking changes from 0.10.0.** Both features are opt-in, and omitting
them behaves exactly as 0.10.0 did.

### Added

- **Spend-cap observe mode** (#8). `caps.mode: "observe"` evaluates every cap
  and records the breach but never throws — for routing real traffic through
  the gateway before you trust your thresholds. Default `"enforce"` is
  unchanged, short-circuit at the first breach included.

  This is not the same as zeroing the caps, which skips the spend sum and the
  cap event entirely and leaves nothing to measure. Observe does the whole
  computation and writes the audit row; only the throw is suppressed.

  `SpendCapEvent.enforced` (nullable) distinguishes "blocked" from "would have
  blocked" — `wouldBlock` is true in both modes, so without it the rows before
  and after flipping the switch are indistinguishable.

- **Caller-defined usage metadata** (#12). `metadata?: Record<string, unknown>`
  on `UsageEntry` and on every call surface that writes rows. For attribution
  the gateway has no opinion on — a background-job run id, a request id — that
  previously had to be dropped by the store adapter, losing granularity the app
  had before it adopted the gateway.

  It reaches every row the call writes, including the easily-missed ones: cache
  hits, the judge's row, and the zero-token row written when an attempt times
  out. The gateway never reads it — not in the cache key, not in routing, not
  in caps.

  Not covered by the `encrypt` hook, which is `inputText`/`outputText` only.
  Keep PII out of it or encrypt it yourself.

### Schema

Additive and nullable, applied in place by `ensureTables` on SQLite and
exported on the pg table defs for drizzle-kit. No backfill:

```sql
ALTER TABLE spend_cap_events ADD COLUMN enforced INTEGER;  -- boolean on pg
ALTER TABLE ai_usage_log     ADD COLUMN metadata TEXT;     -- jsonb on pg
```

## 0.10.0

Timeouts and deadlines, multi-tenancy, and the architecture-critique work.

No type-level breaking changes from 0.9.0, and every feature below is opt-in.
But "opt-in" is not the same as "nothing changes on upgrade" — read the upgrade
notes first if you use the native Anthropic path or `runText` failover.

### Upgrade notes — behavior changes that need no code change to hit you

- **Native Anthropic calls are now bounded at 60s, and this supersedes a
  `timeout` you set on your own client.** Before 0.10.0 the native path had no
  gateway-level bound at all: whatever `timeout` you constructed your
  `@anthropic-ai/sdk` client with was the only clock. It now also races the
  gateway's own `attemptMs` signal (default 60_000), and the shorter one wins —
  so a client built with `timeout: 90_000` and handed to
  `GatewayConfig.anthropic.client` has an effective ceiling of 60s after
  upgrading.

  This is invisible to a test suite: it is a live-latency effect, not a logic
  change, and it surfaces as `AttemptTimeoutError` plus retries under load. If
  your native-path calls legitimately run long (extended thinking, large
  prompt-cached contexts, server-side web search), pin the bound to match what
  you had:

  ```ts
  new Gateway({ ...cfg, timeouts: { attemptMs: 90_000 } });
  await gw.runText({ ...opts, attemptMs: 180_000 }); // or per call
  ```

  The gateway deliberately does not pass the Anthropic SDK's own `timeout`
  (two competing clocks make it ambiguous which aborted a call), so `attemptMs`
  is the single knob for this path.

- **`runText` failover now walks the chain.** See "Changed" below. Failing calls
  that previously threw at the first link now fall through to later ones, which
  costs more and takes longer in the failure case but succeeds where it used to
  throw.

### Added

- **Timeouts and deadlines.** `attemptMs` (one provider attempt, default 60s),
  `deadlineMs` (the whole governed operation, default unbounded),
  `streamFirstChunkMs` and `streamStallMs` (chunk-relative stream clocks), on
  `GatewayConfig.timeouts` and per call. A caller `signal` is now accepted and
  forwarded on every provider path, including embeddings and native Anthropic.
  New errors: `AttemptTimeoutError`, `DeadlineExceededError`, `StreamStallError`.
- **Multi-tenancy.** Optional `orgId` on `GatewayConfig` and per call, scoping
  cache keys, the global circuit breaker, and every store lookup. New
  `caps.orgDailyCents`.

  This closes a gap adopters were already working around rather than adding a
  speculative feature: with no first-class tenant field, integrations were
  repurposing `UsageEntry.userId` to carry a tenant id. If you did that, `orgId`
  is where that value belongs now, and it gets you cache and circuit-breaker
  isolation that a stringified `userId` never provided.
- **Per-task failover chains.** A task's model may now be an ordered chain
  (`TaskModelSpec = string | string[]`) rather than a single id.
- **Mid-stream failover.** `streamStructured` abandons a stalled or retryably
  failing link and restarts on the next. New `StreamStructuredResult.failovers`
  and `observability.onStreamFailover`.
- **First-class judge tier.** `judge` joins `fast`/`power` in `ProviderTiers`,
  with an admin-pinnable `ModelConfigStore.getJudgeModel()`.
- **Voyage embeddings.** `voyage:` model ids are first-class alongside OpenAI,
  with list pricing. New `EMBEDDING_PROVIDER_IDS`, `parseEmbeddingModelId`.
- **`ProviderConfig.requireExplicitDefault`** — throw instead of warn when a call
  falls through to the library's last-resort default provider/model.

### Changed

- Falling through to the library's built-in default provider/model now warns
  loudly (once per registry), naming the assumption and how to configure it.
- Every new failure path writes a zero-token usage row before throwing, so a
  provider call that spent money but never returned still leaves an audit trail.
- `runText` failover now goes through the same `callWithChain` path as
  `runStructured`. **This is the one behavior change since 0.8.0**: `runText`
  previously stopped at the first resolvable link, and now walks the chain on
  retryable errors as `runStructured` always has.
- The `org_id` column is added to `ai_usage_log` and `spend_cap_events` by
  `ensureSchema` on the Drizzle adapters. Nullable, added in place, no backfill.

## 0.9.0

### Security

- Bumped `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai` (2.x → 4.x) and
  `ai` (5.x → 7.x), closing 13 npm-audit advisories rooted in two transitively
  bundled packages: `undici <=6.27.0` (12 advisories, HIGH) and
  `@ai-sdk/provider-utils <=3.0.35` (GHSA-866g-f22w-33x8, moderate). Neither had
  a fix on the bundled major line, so the provider majors were the only route.

### Changed

- `EmbeddingModel` is no longer generic in the AI SDK v7 (`EmbeddingModel<string>`
  → `EmbeddingModel`). This is the only public type that changed shape; callers
  passing a BYO `embeddingModel` may need to drop the type argument.

## Earlier releases

See [ROADMAP.md](./ROADMAP.md), which records what shipped in 0.1.0–0.8.0 and why —
including the v0.6–v0.7 adoption harvest (`runText`, governed embeddings, per-link
temperature) that came from the first production adopter.
