# Design notes

Architecture context and decision history for contributors. Rider-facing
behavior lives in [README.md](README.md) and [docs/](docs/); this file
documents why the plugin is built the way it is.

## Tool registration

- `decision_judge` / `decision_judge_many` are registered as first-class tools (not
  Code Mode nested calls), so every judgment surfaces as its own tool row in
  the timeline - judgments must stay visible and auditable in sessions.
- No multi-state batch endpoint is ever simulated: `decision_judge_many` sends one
  request per item (parallel) and aggregates in code (weighted mean +
  low-confidence flags). Long items are the state; they are never pasted into
  one giant request.

## Description budget

The tool descriptions are a request-schema surface: they run on every
request, so each is budgeted at ~300 tokens. Expansion belongs in the docs
([README.md](README.md), [docs/](docs/)) or in skills for other agents -
never in the schema. The
same rule keeps injected prompt text out of the architecture (see Routing
notes).

## OpenCode internals the plugin leans on

- Plugins cannot skip the primary model turn for user prompts; OpenCode
  exposes result-skips only for the compaction, title, and generate flows.
  The plugin's latency levers are therefore description-led first actions
  and the zero-model command path.
- **Effort / variants**: OpenCode models thinking level as the model's
  reasoning variant (`Model.Ref#variant`). Variant overlays apply when the
  `LanguageModel` is resolved - which reads `session.model` *after* the
  prompt hook fires, so `session.switchModel(..., { variant })` inside the
  hook lands for the current turn. An unknown variant fails the whole turn
  at resolve time, hence the strict filter against the model catalog's
  listed variants. Every real `ModelSelected` publish appends a
  `model-switched` transcript message (also the manual-pick detection
  signal; the plugin records its own switches in plugin storage to
  attribute them).
- **Permissions**: a configured deny rule short-circuits *before* plugin
  hooks (configuration outranks the plugin by construction). The
  `permission/evaluate` hook receives a mutable event: rewriting
  `effect` (`ask` → `allow`) is the approval mechanism, `message` rides
  into the human-facing prompt. The hook also fires for already-allowed
  operations - the approvals hook early-returns there, which is why only
  actual `ask` cases ever cost a decision model round-trip.

## Prompt-notes: history of the removed feature

Prompt-append notes to steer the first action were tried and removed:

1. Broad vocabulary gate (`judge`, `verdict`, `noul`, `system-one`): visible
   false positives on ordinary prose, on skill names, and recursively on
   echoed notes.
2. Precision-first tool-name gate plus echo stripping (`dea696f`): fixed the
   noise class, but the "request vs mention" residual remained.
3. Default-off (`599a88f`), then full removal (`8ecf7fb`): the tool
   descriptions carry the identical first-action imperative on every
   request, and no measurement ever isolated the note's contribution -
   the two surfaces co-existed in every session since shipping.

Consequence adopted as a rule: user prompt text is never edited for
instruction purposes (scrub redaction aside). Semantic gating of the note
had also been considered and repeatedly rejected: a per-prompt classifier
would make every prompt leave the machine, and a visible note cannot ride
on soft confidence. If description guidance ever proves insufficient, the
escalation path is an opt-in classifier folded into the existing per-prompt
routing call (one round-trip, two questions, real since `routeTurn` pair
mode), measured offline first.

## Auto routing: one engine, a record of meta models

Auto model routing and the older auto effort feature share one engine
(`routeTurn` in `src/logic.ts`); `src/index.ts` only performs the
OpenCode-side I/O the outcome declares (catalog lookups, `session.switchModel`,
pin storage). Rationale worth remembering when extending it:

- **Pair mode**: `effort.mode` defaults to `"pair"`: effort routing is on
  for a routing entry and a hand-picked model is left alone. `"always"`
  extends it to a hand-picked model and `"off"` disables it everywhere; the
  old boolean `effort.auto` is a deprecated alias (`true` → `"always"`,
  `false` → `"off"`). When it is on and candidates exist, the
  `(model, level)` question is asked over those candidates, not two stacked
  judgments. Two separate calls would race each other's switches and double
  the latency; one call also lets the criteria state the
  cheaper-model-preference coherently.
- **Record of entries, opt-in disjoint default pools**: `routes` is a record parsed
  by `parseRouteEntries` (`src/logic.ts`). `default` and `review` are built
  in and on by default; they keep the legacy picker ids
  `opencode-decisions/auto` and `opencode-decisions/auto-review` because
  parked sessions and `route-pin` records reference them. Any other key gets
  its own pickup entry after the built-ins. Entry checks are by exact
  `(providerID, id)`, and
  review-kind routing subtracts the `default` entry's pool (explicit
  candidates, sources, and fallback) before offering options only when the
  top-level `poolDisjoint` option is `true`. It defaults to `false`, so both
  entries may route to the same model. Review
  turns use their own criteria (correctness and thoroughness over cost), and
  a route pin records which entry armed the pick so the two entries stay
  distinct after a turn. The deprecated `auto` key and the legacy flat object are parsed
  into the same record with a one-line notice.
- **Agent profiles** (`agents`): the session's active agent (`build`, `plan`,
  `explore`, or a custom subagent id) is the stance signal the user already
  chose, so routing reads `Session.Info.agent` on every prompt. A profile can
  replace the entry kind's instruction text, raise the routing pool's context
  floor, and band the offered effort levels. The entry still owns the pool and
  candidates - a profile never adds or removes models. The floor only raises (a
  stance can demand more context, never less than the entry allows) and is
  applied while candidates are built, so it cannot fight the pool cut; the
  effort band filters the built option set instead of clamping the answer, so a
  pick can never name a level the model does not list, and a model with nothing
  inside the band keeps its nearest level rather than dropping out. Built-ins
  cover `plan` (planning criteria, 200k floor, at least medium effort) and
  `explore` (cheapest model, low-to-medium effort); `build` is the explicit
  baseline. Unmapped agents change nothing, which keeps custom subagents
  opt-in. `agents: false` is the process-wide escape hatch. `criteria`
  accepts a named stance (`@review`, `@plan`, `@explore`) that resolves to the
  canonical text, or `@default`/`@build` to clear back to the entry kind's
  text, so a user-defined review agent references the review stance
  (`REVIEW_AGENT_CRITERIA`) instead of copying it; a named stance is never an
  implicit profile, so it cannot make an unknown agent id route.
- **The stand-down lattice** (in priority order for any prompt): a foreign
  manual pick (newest `model-switched` not matching the session pin) wins
  over everything; a return to the recorded base model re-arms auto; a
  low-confidence answer keeps the current model *without* reverting an
  active routed switch; a judge failure or uninterpretable answer reverts
  to base - but only if the newest switch is the plugin's own, otherwise
  it is a plain skip. The lattice is pure logic and fixture-tested; hooks
  stay thin on purpose.
- **`auto` key rename**: the routing config moved from `model` to `route`
  because `options.model` is also the judgment-model override (a string) -
  one key carrying both a string and an object meaning is ambiguous in
  every config merger, not just OpenCode's. `effort-pin/...` keys are read
  as fallbacks so upgrades from the pre-rename storage keep working. A
  later rename folded the whole group under `auto` when the engagement
  gate changed (see below), and a third rename moved it to `routes` while
  the `auto` key kept working as an alias; that last change keeps the record
  distinct from the `effort.mode` setting and the picker name.
- **Candidate sources** (`routes.<id>.favorites`, `routes.<id>.pool`): an
  entry may extend past the static `candidates` list with what the session
  itself knows - TUI favorites (`~/.local/state/opencode/model.json` under
  `XDG_STATE_HOME`) and the routing pool. The local-usage ranking
  (`sources.opencode`, `session_message` rows over 30 days) was removed
  outright, and the `sources` wrapper followed when pool/favorites moved onto
  the entry: a leftover `sources` object warns and contributes nothing, and
  the public-usage ranking lives in each entry's `pool` cut. Baked
  decisions: sources are opt-in (they widen what routing may switch to) and
  additive-only (explicit candidates stay ahead of sourced ones); the prompt
  hook runs per prompt, so the favorites snapshot is read exactly once per
  process, shared across concurrent hooks via an in-flight memo; it fails
  open (missing file = no candidates from the source), and malformed shapes
  disable rather than guess. Availability gating happens twice: after
  merging, every candidate is checked against *this session's* catalog -
  provider auth and workspace enablement decide membership, so an unavailable
  provider's models vanish from the domain entirely - and known-bad flags
  (`enabled: false`, `deprecated`/`disabled`/... status,
  `time.deprecated`) drop the entry with a once-per-candidate log, while
  unknown statuses fail open.
- **Default pools** (2026-11-03): an entry with no `candidates` and no
  enabled source no longer stays off. It routes from the **live session
  registry** (`ctx.model.list()`), never a static catalog: every chat model
  the host's provider allowlist serves, filtered by `enabled`/status/
  `time.deprecated`, tool support, and a context window. Duplicate models
  collapse by canonical identity (or by model id for Console plans before
  identities are known) to the provider with the lower cache-adjusted run
  cost (the same model is often cheaper on `opencode-go`; an equal price
  prefers `opencode-go` over `opencode`), ranked by the
  public leaderboard, truncated to the top 18. Canonical identity is exact:
  dated builds (`-1017`, `-1214`) are distinct canonical models and never
  collapse together. Leaderboard ids are matched structurally: `-free` and
  provider (`openrouter/…`) suffixes fold, while an undated row goes to the
  newest dated build in its family and a dated row selects that build. The canonical
  identity comes from the Console registry when present, otherwise from the
  `providers.<id>.models.<model>.canonical_model_id` section of the same
  models.opencode.ai catalog already fetched for benchmarks; OpenCode's
  `model.list()` does not expose it for models.dev providers (host issue
  #64845). A custom provider declaring `canonical` inherits that provider's
  catalog identities; otherwise any `console-*` provider id falls back to the
  catalog provider after its prefix. A provider outside the catalog keeps its
  own prices instead of the public measured ones, while usage and strength
  still apply.
  Console training switches gate only `opencode`, `opencode-go` and
  `console-*` models; a row neither side agrees on (Fireworks calls
  DeepSeek V4.1 `v4p1-flash`) is skipped instead of guessed.
  The review split takes the most-used model, the strongest model and the
  best `value` (benchmark strength divided by the same real cost), with no
  cheap slot. The default split takes the most-used model and two best
  `value` picks, so the model the community actually drives is paired with
  two capable affordable models. `value` is
  available on any cut and is on both built-ins; it keeps a capable model from
  being excluded just for not being the most used. The two cuts
  may pick the same model; only `poolDisjoint: true` reserves review's picks
  for itself.
  All four sections of the opencode.ai/data body feed the picks, not just
  the leaderboard order: `sessionCost` (observed real spend) is the first
  cost key, then cache-adjusted token cost - measured
  `tokenPricesUsdPer1M` where present, else the catalog's list and
  cache-read prices, weighted by the measured `cacheRatio` so a steep
  cache discount is priced in. The same cost carries two modifiers: the Go
   plan's allowance factor (`planUsd / monthlyLimitUsd`, from the Go models
   endpoint, `opencode-go` only) and models.dev v2 time-based
   `cost.multipliers` (one small shard per host provider, cached a day,
   evaluated at ranking time). `goPlan` defaults to `"auto"`: the plan id is
   detected from the Console Go status `product` field (using the host's
   experimental Console API for the active org id on OAuth sessions), falling
   back to the base plan; a rate-limited 5-hour, weekly or monthly usage meter
   from the Go usage endpoint suspends the allowance factor until its reset,
   pricing Go models at list price. Literal UTC weekdays, clock windows and
   dates are decidable for a router; service-tier, batch and region rules are
   skipped. Holiday conditions are treated as not in force (no calendar), so
   a `not holiday` wrapper still applies its time window while a positive
   holiday-only rule stays off. A missing or failed source leaves the price
   unmodified rather than guessing; shard refreshes run in the background, so
   the first ranking after a TTL expiry uses unmodified prices until the shard
   answers. OpenCode's `model.list()` exposes no multipliers, hence the
   separate source. Strength reads the
  catalog behind opencode.ai/data in one fetch a day, snapshotted in plugin
  storage. Every result in the 0-100 range counts as a pass rate, which
  excludes Elo and rating scales. Rather than averaging every benchmark a lab
  publishes, the strong axis uses the six single-version views that
  opencode.ai/data shows. They are derived from the catalog as the most
  reported version of each benchmark, limited to the `benchmarkViews` option
  (default six, clamped 1-40), so the set tracks the catalog and old and new
  versions of one benchmark never both count. For each
  view a model's best run becomes a standard-deviation score against every
  catalog model reporting that view, clipped to +/-2.5 and mapped through the
  normal CDF; the reported views are averaged and thin coverage is shrunk
  toward the neutral 0.5. A model with no core evidence scores below every
  measured model. Benchmark cards are keyed by exact model name, keeping
  dated builds distinct; only duplicate cards for one exact name merge newest
  first. A dated build with no own curated-view evidence inherits the whole
  card of the nearest older build in its family (an undated base is oldest),
  while identity, usage and cost stay exact to the build; equal strength
  scores prefer the newer build. When no core view is usable the axis falls back to the
  original within-group percentile mean, and when no group is usable at all
  to the measured output price and then the list price. Usage is the tie-break. On the
  2026-11-03 eligible window this puts `deepseek-v4.1-flash`,
  `mimo-v2.6-pro`, `mimo-v2.6-flash` and `glm-5.3-flash` ahead of the priciest
  model, `deepseek-v4-pro`. Both default
  pools consult the workspace privacy switches, read from the Console API
  (`GET /console/api/orgs/current` -> `org.privacy.training`) with the CLI's
  OAuth session, and drop the models a disabled switch would refuse: free
  promo tiers (`-free` ids or a $0 list price) under `training.free`,
  `-contributor` models under `training.paid`. The model catalog does not
  reflect those switches (a gated model stays listed and enabled, then fails
  at request time with a data-policy error), so the read is separate. It is
  cached for five minutes and refreshed in the background, never stalling a
  prompt. An unreadable policy (no Console session, non-Console deployment)
  keeps the conservative default: every gated model is excluded. The markers
  are structural (`-free`, `-contributor`, price), not a baked model list;
  explicit `candidates` still reach them, bypassing the switch read.
  The default kind's remaining candidates are filtered to the large-model class
  (`limit.context >= 500k`; the authenticated Console lists 200k-262k promo
  tiers beside the models people actually drive, and a tiny tier otherwise
  tops the usage ranking). That filter falls back to the unfiltered
  remainder when it would empty the split, so a small-window catalog still
  routes; a catalog left with only gated models yields empty pools (fail
  closed). Review is otherwise unfiltered and keeps the best models, while
  the default kind can still escalate; with `poolDisjoint: true` the two cuts
  stay disjoint even when the window is tiny. No model ids are baked: a stale id would
  silently degrade into "routing off", and a user without a Console chat
  provider gets no default pool instead of being routed onto another
  provider. The leaderboard is fetched lazily (first prompt on a
  default-pool entry, or the first `/decision-status` open) so plugin startup
  keeps its old latency profile. Routing entries default on for the same
  reason: an entry only routes while the user selects it.
  **Pool cut** (2026-11-03): the pool cut is inlined on the entry itself
  under `pool` (`parsePoolSplit` in `src/logic.ts`), so there is no
  shared pool registry: `true` takes the kind's built-in cut, `false`
  disables it, and an object sets `cheap`/`popular`/`strong`/`value`/`topK`/
  `minContext`. The built-in cuts are `DEFAULT_POOL_SPLITS` (default
  1 popular + 2 value with a 500k floor, review 1 popular + 1 strong + 1 value
  with none). With `poolDisjoint: true`, review-first evaluation
  of the two built-in entries keeps their cuts disjoint; an entry
  that inlines its own cut gets an independent slice over the same ranked
  window (`poolCut`), since the user chose it. Route-time review
  disjointness still subtracts the `default` entry's pool when enabled, so the
  invariant holds regardless of which cut a review entry inlines. It ranks the
  session's chat-model catalog across every enabled provider; `poolProviders`
  (legacy alias `poolProvider`) can narrow it to one or more. `pool` is a boolean-or-object key: named pools
  and the top-level `pools` option were removed while the feature was a day
  old, and a leftover string warns and fails closed (it never silently routes
  onto a cut the user did not configure). `pool: false` leaves an
  unconfigured entry with nothing to route to, and its fallback chain still
  applies. Counts are floored and clamped to the cut's own `topK`; `0`
  disables an axis deliberately, while malformed input keeps the default
  rather than silently turning routing off. `topK` clamps 1-40 because the
  benchmark warm-up fetches one page per window model, at the widest
  configured window. The split key was renamed from `auto` to `default`
  while the option was a day old; "auto" now belongs to the feature name and
  the deprecated option alias only.
- **`tierOf`**: a catalog-cost read that feeds a per-Mtok hint into option
  criteria; OpenCode 2 lists `cost` as a tier array and prices per modality
  (`cost.text.input.price`), so the reader takes the cheapest listed input
  value and still accepts the legacy `cost.input` / `price.perMillion.input`
  / bare-number shapes. Missing data simply yields no hint.
- **Candidate facts** (2026-11-03): the routing state carries a capped
  `<candidate-models>` block so the judge can weigh context size, price,
  cache mix, popularity, and benchmark strength instead of a one-line price
  hint. It is appended after the scrubbed prompt and digest, keyed by
  `providerID/modelID` (the prefix of both option shapes, so pair mode does
  not repeat a model per effort level), and rendered by pure
  `catalogModelFacts` / `modelFactsBlock` in `src/logic.ts` from the live
  session catalog plus the `LEADERBOARD_*` / `BENCHMARK_SCORES` snapshots.
  No new fetch and no object state: the string shape stays. The adapter
  whitelists fields, so host `headers`/`body`/`settings` overlays can never
  leave the process. Every offered model gets a row (up to `MAX_OPTIONS`, one
  per option model) and an over-long row is trimmed at a field boundary
  instead of dropped, so the judge never compares a model without its facts.
  Missing metadata omits the field and never fails the turn; a
  benchmark score is emitted only when `strengthDetails` reports usable
  groups, so the output-price fallback is never presented as measured
  strength. Screening, generic judging, and the tools deliberately carry no
  model facts: their decisions are about content, not models.
- **`.reply` unwrap**: `cachedJudge` returns `{ reply, cached }`; every
  injected judge must unwrap `.reply` (a former direct pass-through typed
  fine, passed tsc, and failed only at runtime - hence the comment at each
  injection site).
- **The auto entry** (`routes.default`): OpenCode has no "auto" model
  concept, so the plugin registers `opencode-decisions/auto` itself via
  `ctx.provider.transform` (Provider.Info.empty + Model.Info.default, a
  closed-port base URL so a direct invocation fails fast instead of
  hanging - fail-visible, never fail-silent). Selecting the entry arms
  routing; after a turn the session rests on the real pick.
  `routes.<id>.fallback` exists because a failure *at* auto would otherwise
  leave the turn running on a dead model - the adapter (not the logic)
  switches to the fallback, keeping it pinned so the loop continues.
  A 2026-10-18 incident showed a configured fallback alone is not
  enough: with no fallback set and a judge that fails fast (auth blip
  right after a service restart), admitted prompts executed the pseudo
  entry anyway - and synthetic wakes (done-check notices, the host's
  restart notice) bypass the prompt hook entirely, so nothing downstream
  guarantees anything for them. The adapter now fails safe before
  judging: at the entry every prompt first switches to the last real
  model the session itself ran, when that model is in the entry's usable
  pool (`emergencyRealModel` with the pool as `allowed` - the pin's
  parked-from ref, else the newest `model-switched` row; history, not
  intent, so no availability re-check is possible or needed), the judge
  refines on top of that placement, and one shared adapter helper
  (`ensureOffEntry`) moves a resting session off the entry before every
  plugin-posted wake - the done-check notice and the idle-triggered
  `session.compact` alike (the built-in summarizer runs a model call on
  the session's current model, exactly the hazard of a synthetic wake
  turn). Irreducible remainder: a host-generated
  synthetic reaching a session that never ran a real model before - the
  entry's closed-port base URL keeps that failure immediate.
  **Boot-window dead turns** (2026-10-21): a fresh session's first prompt
  right after a restart still hit that remainder because two adapter
  defects lined up. (1) Candidate validation ran against the startup
  catalog snapshot; providers activate asynchronously, so every candidate
  read as "absent from this domain" - and `modelInfo` memoized the miss,
  poisoning every later prompt for the process lifetime. Misses are no
  longer cached, and while none of the candidates is listed yet validation
  waits briefly (5 attempts, ~2.5 s, backing off, only in the 60 s boot
  window after setup) before concluding the candidate is unavailable; once
  a candidate is listed a miss is config, not boot, and is not waited on.
  (2) A fresh session has no pin and no
  `model-switched` row, so the emergency chain had no target and the turn
  executed on auto. The adapter now closes with the first named candidate
  when both `routes.<id>.fallback` and history are absent, and a `switchModel`
  the host rejects falls through the remaining usable candidates instead
  of leaving the session parked on the entry. Ordering stays: configured
  fallback > last-used real model (only when it is in the entry's pool) >
  first candidate; apart from the configured fallback, an auto entry never
  runs a model outside its pool. The same remainder bit synthetic wakes:
  with no history or usable pool keys to fall back to (keys persist in
  `route-pool/<entry>` storage across restarts), `ensureOffEntry`
  used to return silently and the done-check notice still posted into a
  guaranteed ConnectionRefused. It now reports "not safe", and the notice
  is skipped (logged) instead of waking a dead turn.
  **Rest on the pick** (2026-12-12): the idle re-park was removed. Every
  routed turn used to pay at least two `switchModel` calls (auto → pick,
  then pick → auto at idle), and the reset's own failure modes ("sometimes
  it does not go back to Auto") came entirely from that round trip. The
  session now stays on the concrete pick; the pin's `to` is the provenance
  that says the placement is ours. `pinOwnPick` keeps a manual pick in the
  stand-down state, and selecting an entry re-arms. A missing judge verdict
  is now safe by construction: the turn runs on the last real model rather
  than the closed-port entry. `ensureOffEntry` is retained only where a turn
  is posted without a prompt (done-check notices, compaction), because
  those still bypass the prompt fail-safe.
- **Prompt-cache stickiness** (2026-12-14): a model switch drops the prompt
  cache the current model has accumulated, so a routed pick now holds while
  that cache is expected to be alive. The freeze is on the model, not on the
  effort: a variant does not invalidate the cached prefix, so a held pair-mode
  pick still applies the judge's effort level to the served model (nearest
  offered level when it is not listed), with no confidence gate. A target with
  no effort level, like a plain model switch, has nothing to carry over and
  holds whole, as do model-only picks and custom non-effort variants. Pair-mode confidence is thinly spread
  over up to 12 options and never reaches a near-certainty bar, so a raised
  bar would either freeze anyway or be meaningless; there is no confidence
  override. A turn starting on an entry is always cold, so selecting the entry
  still places one pick; the freeze then applies to later turns on that pick.
  No new transcript row: the held effort rides the resolve hook, which writes
  a pin as any same-model variant change does; a fully held pick writes none.
  The signal is a lifetime plus a touch anchor. OpenCode's
  `ModelInfo.settings.cache.ttl` (models.dev duration format) is the real
  declared lifetime when a model or provider config supplies it; the
  top-level `cacheTtlMs` option (default 5 min, `0` disables) is the fallback,
  because models.dev's public catalog does not publish a TTL and most
  deployments leave it unset. The anchor is the newest assistant turn on the
  current model whose normalized usage reports a cache read or write, read at
  `time.created`: providers measure the lifetime from the start of the
  request that touched the entry, so that figure is a timer anchor, not a
  hit predictor. An observed read also means the turn topped the entry up
  again, which is why a read alone cannot say whether the *next* turn will
  hit. `settings.cache.warming` extends an existing entry only up to its
  configured duration after the last active request (host default 30 min,
  overridable per model) and cannot create one, so a session with no touch
  stays cold. The check follows the served model, i.e. the cached pick on a
  pinned same-provider pick rather than the session selection, so a hold keeps
  that pick instead of reverting the request to the selection.
  Rejected sources: `SessionHttpResponse` exposes response headers, but no
  mainstream provider sends a cache lifetime there (a few gateways send an
  `X-Cache` hit flag); provider cache-status endpoints are provider-specific
  and are not the automatic caching path OpenCode uses; raw cache-read counts
  alone were rejected as backwards-looking. The result is an estimate,
  documented as such, with a configurable fallback rather than a guessed
  constant presented as detection.
  Where the defaults come from (2026-12-14 research): provider-level default
  lifetimes exist only in provider documentation prose (OpenAI 30m minimum on
  GPT-5.6+, Anthropic 5m, Moonshot 5m, Alibaba explicit 5m; Google, DeepSeek,
  Z.AI, xAI, Mistral, Munito publish nothing for implicit caching), so the
  compiled map in `PROVIDER_CACHE_TTL_MS` carries only the two entries that
  differ from the 5m fallback. Catalogs and APIs checked and ruled out:
  models.dev v2 (capability + pricing only, no defaults), OpenRouter's Models
  API (`default_parameters`, `supported_parameters` and endpoint pricing carry
  no TTL; `cache_write` pricing tiers name supported lifetimes, not defaults),
  LiteLLM's `model_prices_and_context_window.json` (cache costs only), the
  OpenCode Console model schema, Munito's model API, and OpenCode's bundled
  provider packages (none set `settings.cache.ttl`, so that path is dormant
  until hand-written config supplies it).
  **providers.dev** (`/api/v2/entries/{provider}/{model}`, key-free) is the
  one live source that publishes cache lifetimes per model, both
  `documented` and a measured `rely_on_s` (oldest age where >=80% of pooled
  probes hit) with source and date attached. Keep as a follow-up, not
  integrated yet: its `opencode/*` slice today only confirms 5m for Claude
  and Qwen rows (which the map already gets right) and is null for every
  implicit-lifetime model (GPT, GLM, DeepSeek, Gemini on Console lanes),
  i.e. exactly where better data would matter; ids do not match OpenCode
  provider ids (`openai-codex`, `openrouter/...` vs `openai`), so an
  integration needs canonical-id fallback, a staleness policy, and
  fail-open degradation to the current chain. Also noted: measured
  lifetimes exceed documented defaults (Kimi 5m documented, 25-35m
  measured; Z.AI ~10-30m measured vs unpublished), so a measured-data
  layer would contradict provider docs by design. Implemented instead
  (2026-12-14): an observed-hits estimator. A cache read N ms after the
  previous touch on the same lane proves the entry was alive N ms, so
  `cacheTouchPoints` scans the transcript per turn (one scan feeds the
  samples, the anchor and the liveness check) and `samplesFromTouches`
  derives those gaps; the per-process `CACHE_HIT_OBSERVED` memo keeps each
  lane's longest proven gap (stateless otherwise; the transcript is the
  store, the memo survives host-side row trimming). The effective
  lifetime is `effectiveCacheTtl`: the model's declared
  `settings.cache.ttl` wins outright, then the compiled provider default
  outranks the option whether or not the option is explicit, and the
  measured gap extends the base up to the proof; an explicitly set
  `cacheTtlMs` caps the measurement (user intent wins over evidence),
  `cacheTtlMs: 0` still disables everything, and a lane with no measured
  reads behaves exactly as before. Fail-closed guards: mixed timed and
  untimed touching steps in one row break the sample chain (an unplaceable
  touch must not inflate a gap), a gap above a 24 h plausibility ceiling is
  dropped, non-finite inputs drop their source, and a future-dated anchor
  (clock fault) makes the turn cold. Lower bound by construction: samples
  only prove aliveness, so the estimator under-holds like the fallback
  does, and one lucky long sample extends holds up to the proven gap,
  which is the point.
- **Same-provider resolve hook** (2026-12-12): OpenCode 2.2.7 added the
  experimental `session.hook("experimental.model.resolve", ...)`, which
  changes the model used for a request without changing the session's
  selection. A live spike on 2.5.1 established that it mutates `event.model`,
  fires for `title`/`primary` (and per docs `compaction`/`generate`), records
  the resolved model plus usage and cost on the assistant message, and
  rejects a target from another provider with `ModelUnavailableError`.
  Hidden (`enabled: false`) models are valid targets but cannot be the
  session's selected model. Since our default pool is cross-provider and the
  auto entry lives on the synthetic `opencode-decisions` provider, every
  real target is cross-provider relative to the selection: the hook alone
  cannot replace `switchModel`. The adapter therefore judges in the prompt
  hook as before, switches only when the picked provider changes, and
  caches the `(model, variant)` pick for a resolve hook that applies a
  same-provider pick with no switch row. The hook checks pin ownership so a
  manual pick is never overridden, skips titles on real-model selections
  (parked entries rewrite titles too), and is a no-op when the cache is empty
  or the provider differs. It is behind a runtime capability
  check; on older hosts the behavior degrades to the rest-on-the-pick flow.
  The picker shows `(auto:<model>@<variant>)` through a UI-only RPC event,
  since native `model-switched` rows now appear only on provider changes.
- **Virtual auto effort** (2026-12-15): a variant id `auto` is registered on the
  routing entries, their per-provider shadows, and real models (real models only
  when the resolve hook is active: without it an `auto` pick would dispatch as
  an effort value). It is a display-level resting level, never a judge option
  (`routableEffortLevels` filters it) and never a provider effort value (the
  resolve hook rewrites it to the cached concrete variant, including on titles;
  cached picks and emergency targets drop it too). The resting model is
  untouched: the only selection change that carries `auto` is a switch that
  already happens, so enabling this adds no `model-switched` rows. On a
  hand-picked model, selecting `auto` is the arming act for `effort.mode:
  "always"`; the first routed turn goes through resolve rather than a variant
  switch. A session already resting on a concrete level keeps it until its
  next natural switch, so enabling the plugin mid-session needs no row either.
- **Engagement gate rework** (after the entry's lived reality): originally
  auto routing engaged on every prompt of any session and used pins to
  detect foreign manual picks ("stand down until back at base"). The pin
  record now identifies the last placement this plugin routed to. A session
  sitting on that placement stays routed; a manual pick differs in `to`
  and stands down, and selecting an entry re-arms. The storage KEY keeps
  its provenance role (`route-pin` = a session of the auto loop,
  `effort-pin` = a plain effort session), and the per-prompt write keys off
  the outcome's mode (`pair`/`model` → route, `effort` → effort) so the two
  features compose correctly. `routes.default.enable` defaults to `true`.

## Auto done-check: the unprompted-notice carve-out

This is the only feature where the plugin addresses the user without being
asked, so it carries extra invariants beyond fail-open:

- **Trigger**: the `session.idle` event, probed destructively - the
  subscription surface differs across OpenCode versions (async-iterable
  stream vs effect-style `subscribe(name, handler)`), so setup tries both
  and logs a skip when neither fits. The payload extractor (`idleSessionID`
  in logic.ts) is shared with idle-compaction and
  normalizes both eras: v2 events carry the session in `data.sessionID`,
  legacy shapes in `properties`/top level - reading the wrong field does not
  error, it just sees no idle events at all and every idle feature silently
  dies, so the extractor is regression-tested against the v2 shape.
  No event, no feature.
- **Dedupe**: the judged transcript tail (`doneTranscript`) is hashed and
  stored per session (`done-check/<id>`); an unchanged tail is never
  judged twice, and multiple idle fires after one turn cost nothing.
- **Self-exclusion invariant**: the tail excludes the plugin's own
  notices, which is what makes "at most one notice per transcript change"
  structurally true instead of best-effort.
- **Stand-down invariant**: the hash gate alone cannot bound the notice
  count - the agent's reply to a notice changes the tail hash, so a filler
  reply loop would re-trigger the check forever (observed live: a session
  stuck answering "Holding - no change." to its own nudges). After posting
  a notice, the user-message count at notice time is stored in the same
  row (`userCountAtNotice`); the next idle with a user-message count not
  above it stands down before any decision model request. One nudge per user turn.
  Shape pitfall (observed live 2026-10-18): v2 `session.context` rows are
  flat and carry no `role` field - the kind rides as `type` - so a counter
  reading `role === "user"` stands at 0 forever and the invariant silently
  breaks (three probes judged and posted within one second after one turn
  end). The count now falls back to `type === "user"`.
- **Loop detection**: identical consecutive tail rows (whitespace-
  normalized, own notices removed first - a notice cannot mask a run it
  interrupts) flip the tail's `loop` flag; the notice then reports the
  loop ("interrupt or send a new instruction") instead of re-asking for
  the remaining work, which would only continue the loop.
- **Notification, not conversation**: the notice is one synthetic message;
  it never edits turns, never spawns model turns, and states p(complete)
  so the user can disagree with it. Live caution: v2 synthetic posts DO
  join the agent's next model call (the TUI wakes), so each notice earns a
  turn whose end re-arms the check - with the stand-down broken, that is
  the fusillade of near-identical notices observed. Two hardening rules
  came out of it: one probe per session in flight (concurrent copies all
  read the marker as absent and each would post), and setup returns a
  cleanup that hands back the idle subscriptions (a reload must not stack
  old probes beside fresh ones). Later ceilings bound the remaining cost:
  `awaitingUserInput` stands down when the turn ended by asking the human
  a question (a stop for input, not a silent stop), and `DONE_NUDGE_CAP`
  caps total nudges per session (see "Context hygiene").

## Screen-all: scoping lifted from webfetch-only

Screening generalized from a webfetch-only hook to any tool result
(`"screen": { "tools": "all" }`), with deliberate asymmetries:

- **Fail-closed redaction covers every screened tool** (`screenWithholds`):
  `mode: "redact"` withholds an unsafe result wholesale for webfetch *and*
  local tools. This was originally webfetch-scoped (withholding a build log
  can delete the signal the agent needed), then widened deliberately: a local
  tool result can carry injected instructions just as a fetched page can, and
  an operator asking for fail-closed screening should get it everywhere. The
  result is replaced by a note naming the verdict and the override;
  `mode: "annotate"` keeps the content and labels it instead.
- **Self-skip set**: `{ decision_judge, decision_judge_many, decision_find }` - their
  outputs are verdicts about already-judged content; screening them would
  recurse and double-cost every judgment.
- **Generalized cache key**: `{ tool, url, sampled content hash }` instead
  of url-only, so two tools hitting the same URL are distinct entries.

## Context hygiene: transcript writes track anomalies, not calls

Screening every tool used to make the transcript grow with the *number of
tool calls*: the default `annotation: "notice"` posted a `[decision-screen] …`
synthetic row for every result, including passes. That is the wrong scaling
law - a passing screen carries no information the model can act on, and the
rows sit in the transcript until the next compaction.

The rule now is: **synthetic rows are for things the model must act on;
UI-only signals go over the plugin's RPC event channel** (`decision-config`'s
`screen` event, declared in `src/rpc.ts`). The TUI half subscribes, keeps the
last 50 verdicts in durable storage, and toasts anomalies and failures. The
transcript sees:

- a passing verdict: **nothing** (no row, no prefix) in every annotation mode;
- a flagged/unsafe verdict: one row (`notice`) or one inline prefix
  (`inline`) - anomalies only;
- withheld content: the inline fail-closed note plus one row;
- a failed screen: an RPC error event (the inline note stays for fetched web
  content; hosts without an event surface keep the surfaced row);
- a failed judged call: the RPC `error` event, event-first, with the
  `[decision-error]` row as the fallback for hosts without event support;
- an init config fault: buffered past the RPC registration, delivered over
  the `config` event (the `[decision-config-error]` row is the fallback);
- scrub hits: a counts-only `scrub` event (prompt vs tool + hit count; never
  the matched text) - previously console-log-only;
- approval resolutions: an `approval` event carrying action, outcome, and a
  short resource; the TUI toasts deny/gate/fail and stays silent for the
  delegated allow/ask path;
- explicit commands, approval hints, and capped done-check nudges, all
  bounded by design.

Hosts without `registration.events.emit` degrade to the old row for
anomalies/failures only; passes are never re-materialized as rows. The TUI
subscription is authoritative when established, so rows and events never
double-record the same verdict.

Live events are not replayable, so the config fault is also persisted in
plugin storage and replayed through the `configFault` RPC method: a TUI/GUI
that starts after the `config` event still surfaces it, and the TUI dedupes
by message in its own durable store. TUI and panel event subscriptions
re-attach on `server.connected` (ctx.client changes across server restarts)
rather than holding a stale listener; the synthetic fallback follows the new
subscription's state. The audit panel is a **pure renderer**: tui.ts
owns every subscription and writes the shared audit store, so a stale
or unavailable `./rpc` export can never stop the panel module from loading
(that failure mode took the event panel down on a pin update).

## TUI audit panel

`tui.ts` records the judged-event diagnostics - screen verdicts, failed calls,
config faults, scrub hits, and approval resolutions - into a durable
200-entry `decision-audit` ring; `audit-panel.tsx` is a pure renderer. `/decision-audit`
toggles the panel: events render oldest first as
`TIME / KIND / SUBJECT / DECISION / DETAIL` rows with an optional selected row
(`j/k` select, `g/G` top/bottom, `enter`/`space` expand, `y` copy the row,
`c` copy the filtered table, `d` deselect, `esc/q` close, `f` fullscreen,
`a/n/s/e/p/r/x` filter). Anomalies are the warn/error tones, so `n` drops
passing screens and delegated asks. The panel opens at the bottom and follows
new events while nothing is selected; selecting a row stops auto-scroll, and `d` clears
the selection to resume following. The decision cell prefixes a one-cell tone
glyph (`✓` ok, `!` warn, `✗` error, `?` info); emoji are avoided because
double-width glyphs break column alignment. Filter, selection, and
expanded-row state live in the panel's host-owned `decision-audit-view` memory
store, so the keymap layer and the JSX tree observe the same reactive runtime;
opening the panel clears a previous selection. Screen events are generic
(`tool` plus a redacted, capped `call` descriptor), so webfetch is not a
special case; the display label is derived as `call || tool`, with `label`
kept only as a deprecated fallback for older TUI halves. Screen audit rows use
the screened tool as `SUBJECT` and carry `Screened output of: <call>` in
`DETAIL` (command, URL, or path), making clear the verdict applies to the
tool's output, not the call itself; approvals likewise carry action/resource.
Flagged and unsafe screens additionally carry a redacted, capped result
preview shown in the expanded row; passing screens stay content-free. The ring
is TUI-side, so entries start when the TUI is running; the config fault is
replayed through `configFault`. The retired `/decision-screen-history` view is now
`/decision-audit` with the `s` filter.

## TUI status panel

`/decision-status` is the read-only counterweight to the audit trail. The server
half computes one snapshot over the existing `decision-config` rpc (`status`):
deployment health for the effective decision model (cached init/pick
verdicts only, with their check time - the panel never pings), the picker
candidates with cached faults, the session's live routing context (chat
model, engaged entry, active agent and its profile), credential provenance
(source/type/expiry, never material), every enabled feature with its
resolved options and thresholds, and both routing pools after source
merging, review disjointness, and availability filtering, with the reason a
pool is empty. The pool step is assigned by the auto block, so it shares the
prompt path's helpers; it receives the active agent's context floor, so an
agent turn's preview matches what routing would actually offer. The snapshot
load is lazy: it may wait for the one-per-process leaderboard fetch, but
never for a model call.

Like the audit panel, `status-panel.tsx` is a **pure renderer**: `tui.ts`
owns the rpc call, the durable `decision-status` store, and the refresh trigger
(the panel's `r` key calls through an exported holder rather than
subscribing). The panel renders sections in a fixed order - decision model,
candidates, pools, health, features, then severity statistics folded from
the same `decision-audit` ring (ok/warn/error/info counts, per-kind counts, the
newest error). `r` refreshes, `c` copies the text rendering, `f` toggles
fullscreen, `esc`/`q` closes, and a second `/decision-status` run toggles it.

The auto done-check gets the same treatment in miniature: it is the one
feature whose *purpose* is to write a waking row, so it cannot be free.
Instead it is hard-bounded - `awaitingUserInput` stands down when the newest
assistant message ends with a question (the observed false positive: a turn
that asked the user to choose), and `DONE_NUDGE_CAP` (3) limits total nudges
per session, with the counter persisted alongside the stand-down marker.
Worst case is now a constant number of extra exchanges per session,
independent of model chattiness or threshold drift. Its judged tail also
mirrors the host's `toLLMMessage` drops (`NON_CONVERSATION_KINDS`:
`model-switched`, `agent-switched`, `idle`) - those are timeline rows, not
conversation, and a run of them must not consume the 24-message window or
serialize their JSON into the state. (`toLLMMessage` itself is internal to
the host bundle and not callable from a plugin; the drop set is the
reproduction, not a call.) A variant-only `model-switched` row becomes an
`effort` control part in the host's LLM stream, which carries no text, so
dropping it from a text tail is faithful.

## Decision sidebar: opt-in, UI-only, pure renderer

The decision sidebar (`sidebar` option, off by default; `true` or `{ "enabled": true }` opts in) is a read-only, session-scoped summary in the host's `sidebar.content` slot: health/model, pinned usage stats, route, pending approvals, and a judged feed. Three boundaries define it.

**Opt-in, resolved server-side.** The host hands plugin entry options to the server half only - the TUI half's `context.options` is empty - so the server parses `sidebar` (and `toasts`) with the pure parsers in logic.ts and delivers the resolved values over the decision-config rpc (`tuiOptions`); the TUI re-parses them with the same parsers and gates BEFORE wiring: with the option off, `tui.ts` registers no slot claim and wires no sidebar stores, ring, or refresh timer - a test pins that nothing sidebar-shaped is created. Fail closed: no rpc surface, a failing call, or a malformed answer degrades to off. The `permission` (asked/replied) and `usage` events remain emitted unconditionally - no option gating is added around them, since a cheap UI-only emit should not depend on one TUI surface's config.

**Pure renderer.** `sidebar.tsx` reads the event-fed stores and renders; `tui.ts` owns every subscription and the writes to the event-fed stores (the pending ring, the judged feed, the usage totals). The one piece of state the sidebar writes itself is the section collapse toggle. These are memory stores - nothing persists, a restart starts them empty. The sidebar module never imports `./rpc` (the route store handle is passed in through the wiring). `wiring.onSession` is the sanctioned render→scheduler bridge: guarded by closure state (`lastSession`) so `tui.ts` refreshes the status snapshot once per session change, not per render (debounced; a refresh arriving mid-fetch is queued, not dropped).

**No new transcript or audit writes.** The feed mirrors the audit ring's `screen` and `approval` events, projected to the call/resource only - verdict scores and resolution reason tags stay in the audit panel. A short-circuited resolution (no answered judgment) renders with a muted bullet only when quiet (an ok/info tone); gates, judgment-fail fallbacks, and failed screens keep their warn/error color. The kind counters count judged calls only - answered screen verdicts plus approval resolutions that rode a judgment - and are fed by the `usage` event, whose TUI handler is the sole writer of the usage totals. Usage and permission events ride the existing `decision-config` RPC event channel. Fail-closed throughout: a malformed or missing snapshot renders nothing rather than guessing, and secrets are redacted before they reach the slot. The health verdict is process-wide, so its row renders from the latest snapshot regardless of which session it was fetched for.

## Score criteria: the deployment shapes score questions

Judged screening worked against the baked Console deployment for a long
time, then the provider-derived Munito deployment answered every score
question with `422 - Invalid fields: questions.<id>.score.criteria`. That
wasn't an outage or a deployment quirk: a score question must carry
`criteria` as an ordered array of level descriptions (2-10) — the plugin had
been sending score questions bare, which the older Console endpoint accepted
silently. The provider fix earlier discovered this only through probes, so
the API reference (docs.typesafe.ai/api.md, score primitive) is the shape to
code against, not what one endpoint tolerated.

Screening's `secret` question now sends three ordered levels (redacted-clean
/ inert remnants / clearly usable) and the visible secret band stays 0..1:
the wire answer is a probability-weighted position across the levels (can
land between them), so UI-facing values are normalized by the answer's own
legend (falling back to the question's level count). `decision_judge` /
`decision_judge_many` accept object criteria (choice) and array criteria (score)
in their input schemas; compaction's Judge passthrough type follows. A bare
score question now fails at the deployment with the endpoint's own 422 -
fail-closed wording handles that surface like any other rejection.

Same class, second hit: the questions object count. Compaction batched
calls purely by token budget - a big session judged 90+ questions in one
request, which the Console deployment accepted (its schema has no max) and
the Munito one rejected wholesale with `422 - Invalid fields: questions`
(their schema caps `questions` at `maxProperties: 64`; other providers
publish yet other caps - ZeroGPU 16, NDI 512). It 422'd on the first batch,
so every compaction attempt failed the same way, and only compaction:
every other feature stays small (screen 3, approvals 3, decide a handful).
Batches now also wrap at `maxBatchCalls` calls (default 32 = 64 questions,
the largest cap documented today), so each request is valid at the strictest
deployment currently in use. The cost is more requests, each re-sending the
shared state - inherent to splitting, and `stats.requests` reports it.

## decision_find: the cascade and what was simplified

`src/find.ts` ports oh-my-pi's `jfind` cascade
(walk → shortlist → windows → report) with OpenCode's plugin constraints.
Deliberate simplifications, in case the omp version evolves:

- **No sketch triage**: omp sketches candidate files into an LLM summary
  before windowing; here the lexical prefilter plus one `noul` pass over
  file names does that job - one fewer decision model wave, cheaper and
  reproducible.
- **No fs-scan cache**: omp memoizes trees across runs; OpenCode tool
  processes are short-lived, so a cross-run cache would mostly never warm.
  Repeated *queries* still hit the judgment cache.
- **Integrity invariant**: the report ranks files with heat, line ranges
  and excerpts, but never quotes code as authoritative - descriptions and
  the report text both say "read the files before citing them", because
  window excerpts cut mid-symbol and rankings are relevance-only.
- **Secret-path skip list**: directory names that reliably host secrets
  (`.env`, `id_rsa`, key dirs) are skipped during the walk, in addition
  to the text scrub that runs on every judged window.

## Approvals: scored questions under a resolver

The approvals feature started as a single `noul` question - "probability
that approval is safe" - thresholded at 0.85 for enacting an approval. In
practice that stayed prompt-heavy: the question's phrasing biases judges
under the bar (listing every risk makes calibration conservative), a
probabilistic verdict never names what should happen, and routine
workspace-local commands like `rm -rf dist` hit the hard-coded `rm -rf`
gate before any judgment.

The redesign resolves all three. The question is now one three-way choice -
approve / ask / deny, with the option descriptions steering the judge toward
decisive verdicts: routine reversible workspace-local work approves,
clearly harmful work denies, and `ask` is reserved for the genuinely
uncertain middle (its criterion explicitly says it is not for borderline
convenience). A verdict names the action, so enforcement is a pure mapping
(`resolveApproval` in logic.ts): `auto` enacts both decisive verdicts,
`deny` enacts only the refusal, `annotate` never enacts; the winner must
clear `minConfidence` (default 0.85, on confidence-in-the-verdict,
clamped 0-0.99 - the 0 floor seats sub-0.5 bars, the explicit delegation on
unsure scores; pre-2026-10 the floor was 0.5).Originally a per-action allowlist (`approvals.actions`,
default `shell`+`edit`) gated enactment; it was removed because the
`permissions` ruleset already covers its one legitimate use - pinning a
slice that must always prompt with an `ask` rule - while the list itself
grew into an awkward second dial next to the rules. With it gone, every
judged action is enactable, so always-prompt slices must be pinned by
`ask` rules.
Fail-closed is unchanged: a missing, malformed, or unknown choice answer is
never a decision.

Delegation tension: the System One guideline "a probability is never
permission by itself" targets an agent improvising approvals around the
human. The feature still resolves it explicitly: delegation is on by default
(opt out with `approvals: false`), bounded by the deterministic gates that run
before any decision model call, constrained again by the allowlist, and logged. `auto` now
enacts automatic *denies* too (it previously never auto-denied): the decisive
deny verdict is steered to critical operations by its criterion, denies are the
fail-safe direction (a wrong refusal is visible feedback to the agent, unlike a
wrong unattended approval), and below-bar denies still reach the human. The rm
gate narrowed to recursive deletions aimed at absolute or tilde paths;
workspace-local cleanup is judged instead of pre-gated, because it was the
single most common needless prompt.

The second redesign (2026-10, following OpenRouter's decision model approvals
cookbook) returns to probabilities with judge-owned criteria: three `noul`
questions per judged request - `reversible` (undone with `git` or by
rerunning, writes confined to `workspace`; 2026-10 dropped the bundled
locality/no-network clauses after the stats showed them auto-asking every
out-of-workspace read and GET fetch - the largest recorded ask class; the
operator's posture: the agent runs under the user's own account, so host
filesystem permissions bound every path it can touch and out-of-workspace
READS carry no marginal risk - the workspace clause confines WRITES, while
secrets entering context stay covered by the secret-path gate and scrub
and egress by `harmful`),
`serves_task` (a reasonable next step toward the task line, only asked and
enforced when the judged state actually carries one), `harmful` (the old
deny criteria as one score) - and a pure arithmetic resolver
(`resolveApproval` in logic.ts): refuse first (`harmful` at or above the
refuse bar - no reversible score outvotes it), then approve needs
`reversible` at or above its bar, `harmful` at or under the complementary
ceiling (default `1 - approve`, float-normalized so the boundary answers;
an explicit `harmful` override is clamped 0-0.5), and - with a task -
`serves_task` at or above its bar. Everything else prompts, and the first
failing check names itself on the prompt (`reversible 0.74 (below 0.90)`,
`off-task (serves_task 0.09)`, `unclear (harmful 0.40)`). Why invert back:
the three-way verdict covered three criteria with one question and made
the bar a property of a fuzzy verdict ("how confident are you it denies?");
direct per-criterion scores calibrate, and a too-low score explains itself
instead of hiding inside a confidence band. The decisiveness problem the
first redesign solved moves from the judge to the resolver - scores are
permission numbers; what they enact is config.

Config and gates follow the inversion. `mode` becomes explicit
per-point delegation - `onGate`: `deny`/`ask` for what a deterministic-gate
hold enacts - refusal by default (a gate false positive costs the model the
request as tool feedback; `ask` keeps the pre-delegation prompt-holding
posture, and the deprecated `annotate` mode maps its gate to `ask`,
`auto`/`deny` to `deny`), plus `onApprove`: `allow`/`ask`, `onRefuse`:
`deny`/`ask`, and `onNoVerdict`: `allow`/`ask`/`deny` for the unclear band
no verdict resolves (annotate/auto/deny remain as a deprecated alias
mapped onto the knobs, logging one notice) - and `minConfidence` becomes bars:
`approve`/`refuse` verdict bars (defaults 0.5/0.7 - the approve bar at the
noul midline: within an `approvals` setup the operator already delegated,
so anything weakly certain enacts, while the refuse bar above it makes a
refusal need a clearly-harmful score and hands the mid band to
`onNoVerdict`; clamp 0-0.99 - the 0
floor seats sub-0.5 bars, the explicit delegation on unsure scores),
legacy `deny` = `refuse`; unparseable input falls back per-key so garbage
cannot silently raise a bar, e.g. the refuse default for a bare number
that sets both) plus per-question overrides `reversible`/`serves_task`
(own bars, same clamp) and `harmful` (own ceiling). 2026-10, third dial:
the unresolved band gets its own pricing key - `onNoVerdict`
(`allow`/`ask`/`deny`, default `allow`), distinct from
`onApprove`/`onRefuse`, which only govern resolved verdicts; the
enforcement points order as `onGate`, `onApprove`, `onRefuse`,
`onNoVerdict`, `onFail`. The default enacts whatever the bars leave
undecided - the bars only separate refuse from allow, and the outcome note
still names the first failing check (`- allowed by onNoVerdict`) while the
stats keep the reason bands. `ask` restores the annotated prompt the band
always resolved to, and the legacy `mode` aliases pin
`onNoVerdict: "ask"` to keep their old posture. The task line (`taskFromMessages`)
is strict extraction: the newest real user message over the same text
sources messageText reads, minus its JSON.stringify fallback - a row
without text parts supplies no task - own `[decision-…` notice rows and
synthetic kinds skipped, capped at 600 chars (the task feeds a comparison
judgment, relating one operation to a goal - a verbatim long message buys
no serving-score sharpness), scrubbed in the hook. Operations ride the
same tightness: 6 × 1200-char cap, middle-elided so a long command's
final targets always reach the judge (redirect targets, `&& rm -rf …`
live at the end); the transient retry keeps the first three at 300 with
a 60-char tail.
Sandbox posture (`approvals.sandbox`): an operator-asserted claim that the
agent runs inside a filesystem/network sandbox - the plugin cannot verify
it, the same trust family as `onFail: "allow"` - exists only to calibrate
decision model: with it a factual note rides in the judged state and both questions
swap to the sandbox-aware wordings - `reversible` counts a write or
deletion inside the sandbox's allowed writable paths as reversible even
when the action itself cannot be undone (the sandbox bounds every
mistake), and `harmful`'s refusal lanes narrow to what the sandbox cannot
compensate for (uncommitted-work loss, `push --force`, egress, publishing,
`sudo`) while bulk out-of-workspace destruction and system-path contact
fall away: outside the allowed set an operation fails harmlessly, inside
it the operator granted it. The destructive gate defers its holds to the
judgment under the posture (recursive `rm` to `~`/absolute paths,
publishes, `dd`, `chmod 777` - judge instead of denying up front; the
residual misfire risk is capped by what the sandbox actually allows), while
secrets and out-of-project edits hold exactly as always. A wrong-typed
value reads as absent, so a bad claim never silently relaxes the questions.
Gates gained the infra-mutation verbs (terraform/tofu `apply`/`destroy`,
kubectl `delete`/`apply`, wrangler/vercel/fly `deploy`) and `.npmrc`/
`.netrc` secret paths, and shell chains now split on `|` and background
`&` like the other separators (quotes-rough by design: over-splitting
only adds checks, the weakest segment holds the whole request). The
secret-path gate matches per chain segment and exempts metadata-only
shell chains - every segment a name-only command (ls, stat, du, find
without -exec/-ok/-delete), no command substitution, no redirection:
listing cites names and never ingests content, so `ls -l
~/.ssh/sign*` judges instead of gating, while one ingest-capable
command anywhere holds the chain; `.ssh`/`.gnupg`/`.aws` match with a
word-boundary lookahead so mid-argument placements hold too. Verdict
words stay transmit-only (`approve`/`refuse`; "ask" is never a judged
answer), one judged request per permission ask, and the stats event grew
per-question score bands, `asked-approve`/`asked-refuse` counters and
judged token totals - so a bar moves off its default from calibration
data, not taste. The 2026-10 tuning pass added the `reason/...` band
(which failing check resolved the outcome), the transient retry's lean
judged state (same questions on fewer operations - payload traded for fit,
each attempt on its own budget), the fetch-only `curl` fast path and the widened
stdout-only builtin whitelist; `decisionTimeout` was deliberately left at its
default - budgets stay put, payloads got smaller.

Read-only breadth and the built-in tool allows (2026-11).
`approvals.readonlyAllow` (default on) originally covered shell chains only. It now also
covers the actions that can only read by definition (`read`, `grep`, `glob`) -
no local state can change - and the shell analysis gained
repository-inspecting git (`status`/`log`/`diff`/`show`, rejecting `--output`
and `--ext-diff`; `branch` stays judged because `git branch <name>` creates).
Reads stay routed through the plugin rather than being allowed host-side: the
secret-path gate runs before the fast path and is the only thing that catches
`read .env` / `read ~/.ssh/id_rsa`. The fast path emits `readonly: true` on its
stats/audit event, so `/decision-approval-stats` counts the skips in a `readonly`
field and `reason/readonly` band and `/decision-audit` labels them `allow/ro`
instead of folding them into judged allows (`allow/-` stays out of the
calibration bands). `approvals.permissions` resolutions are tagged the same
way with `reason/rule-allow`, `reason/rule-ask`, and `reason/rule-deny`, so a
deterministic rule outcome is never mistaken for a judge verdict in the
stats. The same tag rides the RPC approval event and `/decision-audit` labels rule
resolutions `allow/rule`, `ask/rule`, `deny/rule` (detail "approvals.permissions
rule (no judgment)"), matching the fast path's `allow/ro`. Separately, five actions are allowed by
default - `webfetch`, `websearch`, `skill`, `subagent`, `question` - because
their risk lives in the result, not the request: fetched and skill content is
screened, a subagent re-permissions its own calls against its agent policy,
and a question has no side effect. The defaults are a rule prefix, so an
operator entry (last match wins) puts any of them back under judgment; a bare
`* * ask` entry restores the pre-2026-11 posture exactly. Known limit carried
over, not introduced: the host sends `grep`'s resource as the regex and
`glob`'s as the pattern, so the secret-path gate cannot see a grep search root.

Nested escalations (2026-11). In a child session the host's catch-all
downgrades the built-in agents' own `deny` rules, so `subagent`/`question`
rode the plugin's built-in allow with no prompt, no judgment, and no gate.
`approvals.nestedSessions` (default `"ask"`, also `"deny"`/`"allow"`) now
resolves those two actions when the session has a `parentID`: `"ask"` leaves
the host prompt untouched (never judged), `"deny"` refuses naming the option,
`"allow"` restores the old built-in allow. The policy applies only while the
matched rule is one of the built-in defaults (identity: `approvalRules()`
spreads the same objects), so an operator entry still wins; primary sessions
and `webfetch`/`websearch`/`skill` are unchanged. The `parentID` lookup fails
open (treated as primary, logged once): a plugin-side read must never deny a
tool call the host allowed. `"ask"` is the default rather than `"deny"`
because nesting can be legitimate in custom agents; strict setups opt into
`"deny"`. Outcomes carry `reason/nested` in the stats bands and the RPC
approval event.

Auto-answer questions (2026-12). The approvals rule above deliberately does
not judge the `question` tool's *request*, because asking has no side effect.
Judging its *answer* is a different matter: the host's tool blocks on an
interactive form, and neither `execute.before` (the input has no answer field)
nor `execute.after` (it runs only after the form settles) can supply one.
`permission.evaluate` only approves running the tool. The plugin therefore
replaces the built-in tool's `execute` through `tool.transform`, on by default,
and keeps the original function for every abstention. Each single-select
question becomes one `choice` judgment over scrubbed option labels, accepted
only when the winner clears `autoAnswers.minConfidence` and the
`autoAnswers.margin` gap. The bar uses the approvals scale: it is the raw
probability required for a two-option question (default `0.75`), scaled to
`1/N + (2 × bar - 1) × (1 - 1/N)` for wider ones so one setting keeps the same
decisiveness at any option count; the margin stops a narrow win from being
auto-answered. A below-bar, malformed, or timed-out answer hands the question
back to the human. Choice questions cannot express a free-form answer
or several selections, so option-free and `multiple` prompts stay with the
human. The tool row itself is the visible record, so the feature
adds no transcript row and no RPC event on success; real judgment faults use
the existing `[decision-error]` surface (event first, row fallback), and a caller
abort fails the tool call instead of re-prompting.

Agent-initiated escalation (2026-11). With `onGate`/`onRefuse` at their
`"deny"` defaults a gated or judged-refused action dies silently, and the
observed counter-move is worse than a prompt: the agent retries the same
intent with different phrasings until one slips past the pattern - an
uncontrolled search around the gate. `approvals.escalation` (on by
default, only an explicit `false` disables; wrong-typed values fail
closed to disabled) registers the `request_approval` tool instead: after a
denial the agent stores one pending waiver per session (the exact action +
sha256 of the normalized resource, plus a redacted reason), and the next
matching denial - the deterministic gates and the judged-refusal deny path
only - converts to `ask`, so the human sees the reason at OpenCode's own
prompt. The design deliberately keeps deny as the default outcome (no
waiver, no change) and never auto-approves on a waiver: the conversion is
the prompt, not a pass. The operator's answer arrives as host
`permission.asked`/`permission.replied` events (one consumer per setup,
re-attached with the idle features' backoff so a stream that ends cannot
silently kill grant pinning); only prompts whose action/resources match the
session's waiver link, so unrelated prompts never mint grants. The shell
action's v1/v2 spellings ("bash"/"shell") hash and match identically.
"once" pins a session-scoped grant (in-memory, dies with
the process), "always" pins a project grant by hash with a 24 h TTL
(storage `decision-approval-grants/<project directory>`, one blob per checkout,
pruned and capped at 64 on write), "reject"
pins nothing. A pinned grant allows the repeated identical request before
the gates run - an explicit human decision, not a judged one - but it never
overrides an `approvals.permissions` deny rule or the nestedSessions
policy, and host-configured denies never reach the plugin at all. Fail-closed
details: a storage fault reads as "no grants" (the deny stands); a
wrong-typed `escalation` value fails closed to disabled; a waiver expires after two
minutes, a converted waiver cannot convert a second distinct denial (a host
that evaluates the same request twice reconverts idempotently when the event
names the originating tool call), a reply never clears a waiver the agent
replaced after its prompt was raised, and an explicit deny rule also blocks
waiver conversion on the secret-path gate that runs before rule resolution.
Tool and gate hash the same canonicalized resource, so whitespace or an
absolute/relative spelling difference cannot break the match; exact-request
matching stays strict. A host with no tool session ID stores one sole
waiver, consumed only while no session-scoped request is pending. The tool
is self-allowed only when no operator rule matches it (it has no side effect
beyond the store). Outcomes carry `reason/grant`
and `reason/waiver` in the stats bands and the RPC approval event;
`/decision-audit` labels them `<outcome>/grant` (pinned operator decision) and
`<outcome>/waiver` (agent-escalated prompt).

## Credential self-heal: re-read on worn-key diagnostics

Long sessions can ride a stale CLI-store credential: the plugin (and the
harness's decision-screen runtime) reads `opencode auth export` once per process,
so a key refresh mid-session leaves long-running processes on the old key
until the next restart, with the 401-keyed one-shot re-read firing only on
401. (The expired-key diagnostic the `jev` CLI surfaced came from the
legacy `auth.json` entry; observed histories differ per store level.)

The decision: the credential re-read triggers on a credential-class
rejection (`logic.credentialRejected`): status 401 always, plus any
diagnostic whose text names the key/token/credential/session as expired,
revoked or invalid, whatever status it rides. Deliberately not matched: the
Console's 422 "Upstream request failed: Endpoint is unavailable" wrap -
verified empirically to be the deployment's genuine upstream-outage
surface, not a worn-credential surface (it appears with a valid credential
in place, after the 401 era), so a re-read cannot help and costs one
needless export run. Fetched body detail parsing moved to a `detailOf`
helper shared by the retry check and the final error throw. Fail-closed is
unchanged: no re-read can make a failed call look successful; the retry
fires only when the fresh key differs from the old one, still only against
the default Console endpoint for the cli-store source.

## The db-backed store channel: when the auth-export subprocess is killed by the context

Live fault (Oct 2026): `loadCliStoreCredential` executed
`opencode auth export` through the operator's PATH, but the deployment
that mattered ran the opencode service sandboxed while the operator's
opencode builds are sandbox-wrapped - a nested execution refuses with a
nonzero exit and an empty stdout, for every candidate binary. The chain
fell through to the legacy `auth.json` entry, which held a stale planted
API key, and every judged call rode that key into a 401 with the
replace-the-key remedy. The deployment could not see it as a plugin
fault: normal chat calls authenticate through the host's own credential
path (no subprocess involved), so everything except decision model worked.

Direct probes established the data line: the CLI's `auth export`, run
where nested execution is not refused, returns the active OAuth session
for integration "opencode" (device-method, with a refresh token the CLI
rotates on its own rejections), and the System One endpoint accepts
exactly that session's access token (200) while it rejects the stale
planted key with precisely the diagnostic the toasts had shown. The
export's entry shape matches `parseAuthExport` (`type:"oauth"` →
`access`), so the parsing was never the fault - only the execution plane
was.

Decision: the CLI store keeps two channels, first usable wins.

- `opencode auth export` stays channel 1 (the documented interface; works
  wherever the CLI runs).
- Channel 2 reads the CLI's db-backed store directly (`src/store-db.ts`,
  `src/store-db.test.ts`): readonly sqlite opens of the candidate db
  files (`XDG_DATA_HOME/opencode/*.db`, newest-mtime first), schema
  discovered at runtime - credential-shaped nodes (`{type:"oauth",access}`
  / `{type:"key",key}`, material >= 16 chars) are only accepted when an
  ancestor object ties them to the integration id as one of its exact
  string field values. Scans are bounded (40 tables, 300 rows each),
  transcript-shaped tables (`session|message|prompt|event|snapshot|blob|
  part`) are only entered after the auth-shaped ones come up empty, and
  the whole channel fails closed to `undefined` on any error. The oauth
  session outranks a stored plain key (it is the one the CLI rotates); an
  oauth node whose stored `expires` has passed is rejected as stale, so
  an unrenewable session fails the chain into "no credential" and its
  actionable remedy instead of a guaranteed-401 loop.

Consequences:

- In the faulted service context the plugin now resolves the live,
  rotating Console session without any user action; key rotation follows
  the CLI's own refresh writes (the store re-read on credential-class
  rejection picks the new access token).
- A legacy `auth.json` key that is the only resolvable source and gets
  rejected as expired now surfaces its own remedy (marker wording joins
  the 401 text; `decisionUserError` classes it before the generic
  create-a-new-key branch): delete the stale `opencode`/`opencode-go`
  entries so the CLI store's session serves decision.
- Test isolation note: bun caches `os.homedir()` at process start, so
  run-time `$HOME` mutation cannot isolate store reads - credential-
  touching test files pin `XDG_DATA_HOME` at a per-process nonexistent
  data dir instead.

## Provider resolution: registry-derived deployments, not baked tables

Early support for non-Console System One deployments sketched a plugin-side
profile table and, later, a `provider` plugin option. Both were retired for
the same reason: endpoints configured once in `opencode.json(c)` should not
be retyped into plugin options, and a config change (renamed provider,
moved baseURL) must propagate without touching the plugin again. The model
id now carries the deployment as `<provider>/<id>`.

Resolution uses live sources only. A ref's prefix is looked up in
`DECISION_TARGETS`: the two Console profiles (`opencode`/`opencode-go`) come
from the decision catalog and the Go models endpoint, while every other
provider comes from the OpenCode provider registry (`provider.list`), which
yields `settings.baseURL` joined with the documented `/systemone` suffix and
the models typed `decision`. Custom local providers need no plugin option at
all. Bare ids judge on the default Console route (catalog base, baked
product route as last resort). The suffix is a documented convention of the
System One interface; a deployment that does not follow it is not guessed
around, the init ping reports its own diagnostic and judged calls fail
closed. Every ref is ping-verified before a pick sticks.

The registry read has to tolerate the host's shapes (`{ data }` wrapper,
array, map, and the V2 `ProviderRecord.provider` nesting) and its boot lag:
the config plugin registers locally configured providers during its own
setup pass, which runs after user plugin setup. Targets are therefore
re-read on picker and judged paths, not snapshotted at init. No network and
no credential reads happen on that path; a provider with no resolvable
credential is still offered in the picker and fails closed when judged.

Credentials pair with the ref's provider id: Console profiles keep the
Console chain (the single `opencode` export integration → legacy `auth.json`
entry); configured ids pair with their own integration (their
`opencode auth export` entry → their `auth.json` entry), because the CLI
store lists every logged-in integration. The registry passes the provider's
own `settings.apiKey` (`{env:VAR}` templates resolved) and it outranks the
shared stores. The same provider allowlist gates auto pools and the decision
models offered in `/decision-models`; see "Provider resolution" below.

## Host decision API: one judge for every decision protocol

Direct System One posting cannot cover the decision-model catalog: models.dev
names at least four wire families (System One `/systemone`, OpenAI Decisions
`/decisions`, Cloudflare Run's `{model, input}` envelope and Google
Decisions), and the host's own AI runtime already has an adapter for each.
OpenCode 2.2.0+ therefore becomes the primary judge:
`ctx.experimental.generate.decisions` takes a split ref, resolves the model
and credential host-side, and returns typed answers in question order. The
plugin only translates `noul`/`choice`/`score` into predicate/choice/score
questions and the answers back, and lists `/decision-models` from
`model.list({ types: ["decision"] })` so catalog-only providers appear too.

The handler awaits plugin readiness, so it cannot be called from `setup`:
setup's direct ping is not authoritative for a host-served ref, whose verdict
is deferred and verified on the first judged call using the host transport
judgments actually take. Long-context judgements need the TypeSafe
danger-zone header, which the public host schema cannot carry, so they use
the direct route when the ref has a System One endpoint and otherwise fail
closed. Because the API is experimental, a shape/validation failure or a
changed answer format demotes it for the process and all judged calls fall
through to the plugin's original System One logic; refusals, credential
rejections and provider errors stay fail-closed with their own diagnostics.
The direct path remains the fallback on older hosts.

## Decision-model discovery: the models.dev catalog slice, not static lists

The picker opened with a two-id constant (the long-established Console
models). System One deployments expose no listing route, but models.dev
turns out to serve exactly that listing for them: the provider catalog
filters server-side at `catalog.json?type=decision` - ~45 KB listing every
provider that serves decision models, each model record naming the System
One api base it is served at (`provider.api`), and unknown type filters
answer 400 instead of silently serving the unfiltered catalog, so a passive
contract change cannot be mistaken for an empty catalog. The canonical
`models.json?type=decision` (5 KB) was probed as the lighter alternative
and deliberately not taken: only the provider-keyed slice links model ids
to deployments, and one 45 KB fetch also named the ENDPOINT - the same
document every endpoint previously needed a baked constant for.

The piece that demoted the constant is the shape trick: the System One
base nests per model record (`provider.api`), while the provider-level
`api` field is the provider's *chat* base - verified live
(opencode: `…/inference/openai/v1` vs `…/inference/systemone/v1`), the
exact reason the Console chat baseURL can never serve System One. Reading
only the nested field makes the record a machine-readable version of the
old comment "the chat baseURL does not serve System One"; composing it
with the documented `/systemone` suffix yields precisely the formerly
baked Console endpoint (pinned by test), so `CONSOLE_SYSTEMONE` demotes to
the documented last resort - a passive fallback now, not a source of
truth. The registry-first order stays intact: host ids read the OpenCode
provider registry before the catalog is consulted at all, and the late
boot-resolution retry keeps that order.

That registry is also the host's `enabled_providers` / `provider.use` policy
surface, and the gate applies to the `/decision-models` picker as well as chat
routing: a provider the session does not serve is not offered in the picker.
The provider registry is authoritative and is read at the plugin's location;
a decidable model catalog of all types (so decision-only providers still
count) can only narrow that set. Bare picker refs count as the
deployment's own `opencode` provider. An undecidable registry (no `activation`
shape, empty, or unreadable) fails open, and a failed read keeps the last
decidable set. Both are re-read on picker and judged paths
because config providers register after user-plugin setup, and a failed read
keeps the targets already discovered rather than erasing a valid pin. A pin
that was already stored still judges through its own ref; the gate only
decides what the picker lists.

Fetch discipline: once per process at init with a 10s timeout, mirrored
into plugin storage; a failed fetch serves the storage snapshot (any age,
because every candidate and endpoint is ping-verified before a judged call
rides it - a stale catalog can only ever produce a verified-failed pick,
never a silently wrong one), and zero sources leave the picker on its
minimal offline default (only entries whose deployment can be resolved) while
Console endpoints fall to the baked route.
Ingest is guarded on two axes: records must carry the explicit
`type:"decision"` marker (a slice that ever mixes cannot leak a chat model
into the picker), and the parser only reads the wrapped provider/model
shapes a 200-and-JSON response can produce - anything else parses to an
empty index and the fallback chain applies.

## Init deployment check: ping the model, fail closed, two toast layers

No System One deployment exposes a model listing (Console and inference
hosts both POST-only; a wrong-method GET probes 405 unauthenticated), so
"the configured model exists here" is verified the only honest way: one
minimal POST at plugin start - a single noul question, a one-line state, a
10s timeout. A healthy decider answers in a token; an unknown model
answers the endpoint's own 400 model diagnostic; a wrong credential
answers its own 401; an unregistered host id fails before any call with a
named remedy. Strictly no-config inference: when no credential resolves,
the ping is still attempted unauthenticated - a deployment that needs
none (verified by its own 2xx) stays usable, one that answers 401/403
produces the no-credential fault with the chain's remedy rather than a
generic rejection.

Fault surfacing is layered to match how the operator experiences it. The
**config layer** (`[decision-config-error]` rows) fires when the broken
deployment's fingerprint (sha256 of endpoint|model) differs from the last
one recorded in storage: once per config change, across restarts, because
a persistent misconfiguration needs exactly one heads-up, not one per
session. The **per-call layer** (`[decision-error]` rows, the established path)
fires on every failed decision model call. Actionable classes keep
their stable remedy titles (`decisionUserError`), everything else - timeouts,
5xx, refused connections, opaque diagnostics - surfaces the raw failure
text flattened to a one-liner (`surfaceTitle`), and routing/effort judge
failures join the same channel through `RouteOutcome.apiFaults` instead of
staying console-only. The per-call failure text itself is composed once
(`deployFaultText`): the config row reads the message (host, model,
remedy), every judged call throws the per-call surface so existing
call-site catch paths surface the identical failure a live outage would.

Surfacing cadence history: the per-call layer tiered down from a 60-second
per-message cooldown to session-scoped dedupe (once per session per error
kind per deployment fingerprint, user-actionable classes only) to the
current no-dedupe per-call surface. The session notch was deliberate -
cadence keyed to sessions/configs is what the operator reasoning about
"is it still broken?" needs - but a live credential outage flipped the
verdict: with approvals' `onFail: "ask"` the failures materialize as
repeated prompts anyway, so hiding the cause made every prompt
unexplainable, and per-call toasts make the noise track the damage
one-to-one instead. If toast volume ever needs taming again, start from
the config layer's fingerprint-gate lesson, not a time-based cooldown.

The 60-second cooldown then came back in a narrower role, and for a
different reason: a posted `[decision-error]` row wakes a turn, so an
idle-triggered probe (done-check, idle-compaction) that fails on a dead
deployment feeds itself - turn ends, idle fires, judged call fails, row
posts, row wakes a turn whose end is the next idle. Cadence keyed to
damage cannot stop that: the damage recurs per wake. The cooldown keys
on (session, row title) and only keeps the same failure from re-surfacing
inside one wake cycle; the outage still toasts per window, and the loop
sources themselves stand down (done-check stores its stand-down marker
on probe failure, idle-compaction backs off 120 s per failure).

Idle auto-compaction needed a second brake for a different failure: a pass
that runs but yields no summary (nothing stale enough, `minReduction` short,
summary over cap) leaves the transcript above the target, so without a gate
every later idle re-judged the same history - one decision model pass a minute, forever,
on a transcript decision model cannot prune (prose-heavy, or no unpinned calls). The idle
marker now carries the watcher's estimate, the hook parks it as a skip, and
the watcher retries only after real growth (15 % of the transcript at the
skip, at least 4000 tokens). The marker also moved to *before* the
`session.compact` request: the hook runs inside that call, so the old
write-after ordering made idle-origin passes look native - a skip fell
through to the built-in summarizer instead of aborting, and the yield-window
bookkeeping misfired. Skips also stopped surfacing as failures (2026-11): a
guard shortfall or a duplicate idle request throws an `idleCompactionSkip`
marked error. The hook has to throw so the built-in summarizer does not run on
an idle trigger, but the hook and watcher only log the skip - no toast, no
transcript row, no 120 s failure backoff - and the growth gate handles the
retry. The hysteresis itself holds because v2's
`session.context` returns the active messages after the last compaction, not
the stored history; the idle estimate therefore resets on a successful pass
while earlier messages stay on disk.

Shape trap (2026-11): `session.context` rows are the flat v2 timeline shape
(`type`/`text`, assistant parts tagged `text`/`reasoning`/`tool` with input and
output nested under `state`), while the compaction primitives consume the
hook's LLM shape (`role`, parts tagged `tool-call`/`tool-result`). The idle
watcher fed the raw rows to `messageChars`/`collectCalls`, so it counted only
assistant text (a 129K-token session estimated ~3.7K), never crossed its
target, and would have found zero tool calls even if it had. `contextMessages`
normalizes both shapes now; the resting-point lookup still reads the raw rows
because its `model-switched` seats are dropped by normalization.

Second shape trap in the same path (2026-11): after a compaction the active
context is the `compaction` row plus what followed it - and that row carries
the host's kept recent window as `metadata.recent` (a rendered text replay,
~110K chars in the observed session). `contextMessages` dropped the row for
having no `text` field, so the estimate fell to the post-compaction rows only
(~48K) while the UI showed 122K, and idle compaction never retriggered.
Compaction rows now contribute `summary` + `metadata.recent` (top-level
`recent` in legacy rows) as one system text message, which `messageChars`
counts and `collectCalls` ignores.

Screen-failure presentation changed in the same commit family: a failed
screen on a local tool (shell, reads, edits, MCP) no longer prefixes and
truncates the tool's own output - the failure is its own surfaced row, and
the tool result stays intact; the inline fail-closed annotation remains
for fetched web content only (`inlineScreenFailure` in logic.ts), where a
failed screen means possibly-injected content is about to enter context.
That surfaced row then moved to the `screen` RPC event (see "Context
hygiene"): the diagnostic toasts in the TUI without a transcript row, and
only hosts without an event surface still write the row.

## Judgment model fallbacks: same deployment, retryable failures only

The single-model configuration made a transient 429 or a removed model
take every judged feature down until the plugin restarted. The optional
`fallbacks` list adds an ordered chain behind the effective primary
(session pin, then `model` / `DECISION_MODEL` / default) without weakening the
fail-closed stance:

- Every member comes from the same `provider` resolution, endpoint, and
  credential chain. A 401/403 cannot be fixed by another model, so it
  surfaces immediately; so does a model-relative 400 and a caller abort.
  There is still no fallback between deployments.
- Only retryable failures advance: 402 (a free fallback may still answer),
  408/425/429, 5xx/outage, and network or timeout errors. The classification
  is `judgeFailureRetryable` over the same `classifyDecisionFailure` vocabulary
  the init check and error rows use; a status-less transport failure
  (Node's "fetch failed", Bun's "Unable to connect...", the fetch cause
  code) classifies as outage and carries a `transport` marker.
- The whole chain is ping-verified at startup, except when the primary's
  fault is deployment-wide (credential, gate, no endpoint, or a
  transport-level outage: an endpoint that fails fast - refused connections,
  DNS - answers for no model, so pinging the rest cannot help; a blackholed
  network times out per member and still walks the chain) or the endpoint
  resolves after the init check, which pings the primary alone. A 5xx
  outage or a slow-model timeout stays per-model so a healthy fallback can
  still be found. A member that does not answer
  is cached as faulted and skipped; the init config fault fires only when no
  member answers, and it keeps the primary's wording.
- A judged call that fails retryably demotes that model for
  `fallbackCooldownMs` (default 1 h; 0 disables), so a rate-limited primary is
  not re-hit on every turn. The last member is always attempted - something has
  to run.
- The first retryable failure advances and emits one warning per
  session and model pair, naming both models; `fallbackNotify: false`
  suppresses it (the warning rides the `decision-config` event surface, and
  `/decision-status` names the serving model as the remaining signal). If the
  chain is exhausted, the primary's diagnostic
  is thrown, so single-model callers see exactly the failure they saw before;
  when the cooldown filter demoted the primary before the call, its own
  failure from the demotion is thrown (kept across fallback-served calls,
  cleared when the primary serves again, and passed only while it is
  actually filtered, so a fresh failure always wins over a stale one).

