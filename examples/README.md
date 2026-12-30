# Examples

- **[node-basic.mjs](./node-basic.mjs)** — smallest possible governed call: memory adapters, one prompt, spend caps on. Run with `ANTHROPIC_API_KEY=... node examples/node-basic.mjs`.
- **[nextjs-server-action.ts](./nextjs-server-action.ts)** — Next.js App Router server action with per-user caps, Drizzle usage store, and cache-off for PII.
- **[worker-http.ts](./worker-http.ts)** — the HTTP gateway on Cloudflare Workers: one deployment, many apps, per-app usage attribution.

- **[scout-adapter.ts](./scout-adapter.ts)** — the gateway behind an application's own model interface. The worked case is Scout, a chat runtime that declares the pipeline it needs (a streaming chat turn with tools, short text calls, structured classifiers, a prompt read) and has the host implement it. The adapter maps each to a governed call, makes one chat turn one governed run, turns every refusal into the reason the runtime shows the user, and warns when a safety classifier is refused by a per-user limit (the fix is `userLimits.exemptSlugs`). Read its header before copying it; the notes there are the non-obvious parts.

Copy these into your app and adjust imports and env. CI typechecks them (`npm run typecheck:examples`) against the stubs in [`_types/`](./_types), which stand in for your app's own modules. `scout-adapter.ts` also has tests ([scout-adapter.test.ts](./scout-adapter.test.ts)), run by `npm test`.
