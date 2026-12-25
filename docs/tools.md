# Decision-model tools, commands & the audit panel

The tools use a `decision_` prefix and the commands a `/decision-` prefix, whatever decision model judges, so the guidance below applies whether you run `jev-1.16` or another decision model.

## The judgment tools

Registered with `"tools": true` (default):

- **`decision_judge`** - one judgment state per call, with typed questions: noul (probability of yes), choice (pick among bounded options), score (rate against 2-10 ordered levels).
- **`decision_judge_many`** - the same question over many items in parallel, aggregated in code (weighted mean + low-confidence flags).
- **`decision_screen`** - on-demand junk/prompt-injection/secret-material screening of pasted or suspect content, complementing the automatic screen that fetched results already get (see [Screening](screening.md)).

Every judgment shows as its own tool row (`Running decision_judge…`) in the timeline, and the tool descriptions carry the when-to-call guidance - screening, claim verification, ranking, bounded choices, scoring, and self-contained classification questions - plus skip rules and confidence thresholds. No companion skill is needed.

In Code Mode, `decision_judge` is projected with its own short description and compact input/output schemas (a probability map), so scripting an agent does not carry the chat-mode prose. On OpenCode hosts older than 2.4.0 it keeps the plain boolean Code Mode form. The other judgment tools stay out of Code Mode: their outputs are large objects meant for the model, not for scripts.

### `decision_screen` input/output

Inputs: `summary` (one line naming what is screened), `content` (the untrusted text, verbatim), and an optional `source` (origin echoed in the report).

Output: `junk` and `injection` probabilities, a `verdict` (`pass` / `flagged` / `unsafe`), a plain-language `verdictText`, and the `scrubbedHits` count when the content contained secret-like tokens. Same cache as automatic screening: repeating the same content costs nothing.

## Cache

Replies for identical (transport, provider, endpoint, model, state, questions, long-context flag) are served from durable plugin storage; host-judged and direct System One answers never share an entry. Only answers are persisted, never the state text.

## Commands

| Command | What it does |
| --- | --- |
| `/decision-screen <url \| file>` | one-shot junk/injection/secret verdict for any URL or local file |
| `/decision-done-check` | completion self-check over the recent session transcript (see [Done-check](done-check.md)) |
| `/decision-compact` | compacts the session now with decision-model judgments only, never falling back to the built-in summarizer (see [Compaction](compaction.md)) |
| `/decision-approval-stats` | lists which command patterns trigger approvals and how they resolve, so recurring asks can become explicit permission rules (see [Approvals](approvals.md)) |
| `/decision-models` | opens the session's decision model picker directly (one enter, like `/models`); every pick is ping-verified before it sticks (see [Provider](provider.md)); `ctrl+f` stars/unstars the highlighted pick live (the asterisk, the Favorites/Recent sections and the shortcut label update in the open dialog, like the built-in picker) and `ctrl+r` clears the pin; `ctrl+a` opens OpenCode's connect-integration list, like `/models`. The footer shows `connect integration` and the live `favorite`/`unfavorite` action in the built-in style (label with its key in muted text); navigation uses `↑↓`/`ctrl+p`/`ctrl+n` (wrapping), `pageup`/`pagedown` and `home`/`end`, with mouse hover/click, matching `/models`. The picker lists the decision models OpenCode registers (its host decision-model catalog on 2.2.0+, otherwise the providers configured with `type: "decision"` models) from providers the host still serves: `enabled_providers` / `provider.use` hides a denied provider's models, using the location-scoped provider registry as the authoritative gate (a decidable model catalog of all types can only narrow it), while an undecidable registry fails open. Models are pinned as `<provider>/<id>` and judged on the host's decision API or that provider's System One route. A model without a credential is still listed but fails closed when picked. Rows show the catalog's display names under Favorites, Recent and provider headers (separated by blank rows, in the built-in order); typing filters the list into a flat, relevance-ordered fuzzy view (the built-in picker's scorer: the model name weighs double, then provider and ref) where the provider appears as muted text beside each name (as it does in the Favorites and Recent sections, where the provider no longer comes from the group header) |
| `/decision-audit` | opens the audit side panel with screen verdicts and judged-event diagnostics |
| `/decision-status` | opens the status panel: decision model, session routing and agent, candidates, routing pools, the expandable full pool ranking (`p`), deployment health and credential provenance, enabled features, recent event severity |

## The audit panel (`/decision-audit`)

The panel carries screen verdicts and judged-event diagnostics - errors, config faults, scrub hits, approvals - oldest first in a `TIME / KIND / SUBJECT / DECISION / DETAIL` table.

- `a`/`n`/`s`/`e`/`p`/`r`/`x` filter (all/anomalies/screen/errors/approvals/scrub/config)
- `j`/`k` select, `g`/`G` top/bottom
- `enter`/`space` expand, `y` copy the selected row, `c` copy all
- `d` deselect and resume following the newest, `f` fullscreen, `esc`/`q` close
- The panel opens at the newest row and follows it until you select one; long events are cropped to one row (click to select and expand). Filter chips are clickable too.
- Screen rows keep the redacted, capped call that triggered them (`Screened output of: <call>`); flagged/unsafe rows add a capped result preview. Passing screens store no content.
- Mouse selection is disabled in the panel; use `c`/`y` to copy.

## The status panel (`/decision-status`)

One read-only snapshot of the plugin, in sections:

- **decision model** - the model that actually judges this session (a `/decision-models` pin wins over the chain default), the provider, and the endpoint; the session's chat model, whether routing is engaged (`model + effort`, `model`, `effort only`, or `off`), the concrete model serving the turn when it differs from the selected model, the routing entry that armed it, the active agent, and the agent profile applying to it;
- **available decision models** - the picker candidates, with cached deployment faults (`✗ 401 unauthorized`) and a marker on the current one;
- **model pools** - every routing entry separately (`auto`, `auto-review`, and any custom meta model): how many candidates are usable, what the config declared, what the sources merged in, what `poolDisjoint: true` excluded, the fallback, the default-pool shape when it applies, and why a pool has no usable candidate (nothing declared or sourced, no Console chat models listed, every candidate shared with the default pool under disjoint pools, or none available in the session catalog). A pool preview applies the active agent's context floor, so it matches what that agent's turn would be offered;
- **pool ranking** - collapsed to a one-line count; `p` expands the default cut's routing window (topK by usage) ordered by each pool source: `cheap` (ascending real cost), `popular` (leaderboard order), `strong` (the same curated-view strength scores the cuts compare; models without benchmark evidence omitted, or the output-price fallback order when no benchmark group is usable), and `value` (that score divided by real cost, models without benchmark evidence omitted); every route that can route to a model marks it with the entry's title (`(Auto)`, `(Auto Review)` for review-kind routes, marked `Auto Review*` with an exclusion legend only when `poolDisjoint: true` keeps review-kind models out of the default cut); consent-blocked models are never ranked and are listed separately;
- **health** - the cached init/pick deployment verdict and when it was taken (the panel never pings), the decision-catalog source (`live`/`snapshot`/`none`), whether the `decision-config` event channel is available, the credential provenance (registry-passed apiKey / CLI store / legacy store, key or OAuth, OAuth expiry), and the plugin plus detected host version;
- **features** - every feature with its resolved options: screen mode/annotation/tools and verdict thresholds, scrub, tools, commands, cache (with process-local hit/miss counters), cacheTtlMs (fallback prompt-cache lifetime for routing stickiness), the resolved Go plan (its source and allowance state with the next reset), effort.mode and its confidence floor, both routing entries and their confidence floors, agent profiles, done-check and its nudge count, find, approvals policy and bars, compaction mode, and the per-event toast floors;
- **recent events** - ok/warn/error/info counts and per-kind counts folded from the `/decision-audit` ring, plus the newest error.

`r` refreshes the snapshot, `c` copies it as text (with the ranking expanded as shown), `p` expands or collapses the pool ranking, `f` toggles fullscreen, `esc`/`q` closes, and running `/decision-status` again toggles the panel. Event statistics update live while the panel is open; the other sections refresh on `r` or the next open. Mouse selection is disabled in the panel.

## The decision sidebar

Opt-in: `sidebar` (or `{ "enabled": true }`) in the plugin options wires it, and the wiring re-attaches on `server.connected` like the panel subscriptions, so a running TUI keeps its sidebar across a service restart; off by default, and with the option off the TUI registers no sidebar slot claim and wires no sidebar stores or refresh timers. The option is parsed by the server half and the resolved value reaches the TUI over the decision-config rpc (`tuiOptions`) - the host hands plugin entry options to the server only, so the TUI half cannot read them from its own context; a TUI that cannot read them (no rpc surface, a failing call, a malformed answer) degrades to off. When on, a read-only, session-scoped summary in the host's sidebar slot - no command opens it, and it carries no affordances beyond collapsing the section. The whole sidebar is one section: a single header row at column 0 (`▼` expanded / `▶` collapsed, bold title `Decisions`) toggles on click and folds all the content beneath; the collapse state is UI-only (a memory store, default expanded, preserved across a service restart and reset only by a TUI restart) and the folded section renders its header alone. Under the header the health row comes first, then the pinned usage block; the bulleted rows follow the host's sidebar row grammar - the Workflows section's: a tone-colored bullet, a bright label, and a right-aligned muted stat on the primary line, with an optional muted detail line indented two columns under the label - top-down, highest attention first, and a subsection with nothing to show renders no rows:

- **health/model** - `• model` with the effective decision model right-aligned (a `/decision-models` pin wins over the chain default, same as `/decision-status`) and a muted detail for the serving/fault state. An unchecked chain (no ping verdict yet - a host-served ref defers its setup ping until the first judgment verifies it) reads a bare warn bullet (the color carries the state; no detail line), never a FAULT; a checked-and-failed chain reads an error `FAULT - <diagnostic>`. The verdict is process-wide, so the row renders from the latest snapshot regardless of which session it was fetched for; a malformed or missing snapshot never renders. Rides the `/decision-status` snapshot, which the TUI refreshes at startup, on session switch (and on `r` in the panel), and - while the snapshot reads unhealthy - on every judgment event, so the line converges once a judgment proves the chain serves.
- **usage (pinned under the health row)** - bullet-less, as two muted stat lines: `N judged · med Xms · last Yms` (every judgment served, cache hits included - a cache hit answered a verdict; it just spent no model call - plus the median of the last 10 fresh calls (`med`) and the newest of them (`last`), both segments dropping until a fresh latency lands; the numbers render bright and the labels muted) and - only once calls beyond shell land - the cumulative per-kind counts `shell (n) file (n) other (n)`, zero counts left out and the order fixed. The kinds classify the tool/action of the judged calls that carry one - every answered screen verdict and every approval resolution that rode a judgment; internal judgments (done-check, compaction, question auto-answers, find/judge tools) and short-circuited resolutions carry no kind and stay out of the counts: `shell` = shell/bash, `file` = read/edit/write/multiedit/glob/grep, `other` = everything else (webfetch, task, permission, …). The counters are cumulative, not the ring's - the feed ring is capped at 20 and the counts outgrow it. Both lines are cumulative process-wide totals and need not sum: line 1 counts every judgment event served - screen, approvals, and internal (done-check, compaction, question auto-answers, find/judge tools) alike - line 2 only the judged calls that bucket into a kind. In-memory only; nothing persists and a restart starts at zero.
- **route** - `• route` with the effort variant (or pin tag) right-aligned and the concrete routed model as the muted detail, from the same route events the footer reads.
- **approvals** - pending prompts only, one line each: `• <action>: <elided resource>` with the warn bullet, the redacted resource elided like every other field. Resolved judgments live in the feed below, in the same one-line grammar. The pending ring is bounded (cap 20, 30-minute TTL): a missed reply expires instead of lingering - a scheduled prune clears it on expiry even while the sidebar sits idle. The ring rides the approvals permission bus, which only attaches while approvals are enabled with escalation on: with `approvals` off entirely, those rows and their resolutions stay empty (host permission prompts still appear, the sidebar just does not see them); with `approvals.escalation: false` the bus never attaches and the pending rows stay empty, while approval resolutions still feed the judged feed.
- **judged feed** - the newest judgments for this session, newest first (cap 5, ring cap 20): every screen verdict (pass included) and every approval resolution (auto-allow/ask included) on one line - the tool/action plus the redacted, elided call/resource, as in `• shell: echo …` - with the colored bullet carrying the verdict's tone (pass/allow green, flagged/ask amber, deny/error red). A short-circuited resolution (no answered judgment) renders with a muted bullet only when its tone is quiet (ok/info - the read-only fast-path, matched rules, pinned grants, the nested policy, waiver allow/ask); gates, judgment-fail fallbacks, and failed screens keep their warn/error color, so a quiet auto-allow reads as no verdict while a gate or refusal stays visible. The verdict text and the detail line are gone: the color is the verdict; how a resolution resolved (`allow/ro`, `deny/rule`, …) stays in the audit panel. The feed is a UI-only memory ring fed by the same `screen` and `approval` events the audit ring records - no transcript rows, no audit rows; a restart starts it empty. The feed adds no new emits; the sidebar's other events are the UI-only `permission` and `usage` ones, emitted by the server regardless of the `sidebar` option - no option gating is added around them, since a cheap UI-only emit should not depend on one TUI surface's config.

Everything shown is UI-only: the sidebar writes no transcript rows and nothing persisted (the pending ring, judged feed, usage totals, and collapse state are in-memory only); it reads the durable status store. Secrets are redacted before they reach the panel. Mouse selection is disabled.

## Event toasts (`toasts`)

Each UI-only event has a severity. `toasts` sets a **minimum severity** per event: the event toasts when its severity is at or above the floor. The default floor is `error`, so by default only error-severity events show a toast, except `warning`, which toasts at its own severity; `/decision-audit` still records every event either way. Like `sidebar`, the option is parsed by the server half and consumed by the TUI over the `tuiOptions` rpc; without it the built-in floors apply.

| Event | Severity | Fires on |
| --- | --- | --- |
| `screen` | `warning` for flagged, `error` for unsafe/unavailable | a non-pass screen |
| `error` | `error` | a failed judged call (one per 60 s window per title) |
| `config` | `error` | one init deployment fault per changed config |
| `warning` | `warning` | a degraded source: the OpenCode Go monthly-limit source could not be fetched or parsed (routing falls back to list price), Go plan auto-detection failed (the last detected plan, or the base plan, is used), or a Go usage meter became rate-limited (the allowance discount is suspended until its reset) |
| `scrub` | `warning` | secret-like tokens removed from a prompt or tool input |
| `approval` | `error` for deny/gate, `warning` for a judgment failure | a refusal, gate hold, or failed judgment (allows/asks stay quiet) |

Severities are ordered `info` < `success` < `warning` < `error`. A floor is inclusive and upward: `"warning"` means warning **and** error toast; `"info"` means everything. `true` shows every severity, `false` never toasts that event. Omitted events keep their built-in floor (`error`, except `warning` which defaults to `warning`); unknown events and invalid values are ignored.

```jsonc
{
  "toasts": {
    "screen": "warning", // also show flagged screens
    "scrub": "info",     // show every scrub hit
    "approval": false    // never toast approvals
  }
}
```

## Skills

None needed, and none should be loaded on OpenCode with this plugin - the tool descriptions, hooks, and commands carry the whole job. For other agents (no plugin), the standalone `jev` CLI is the path, and the portable skills in [`atvari-eu/skills`](https://github.com/atvari-eu/skills) can drive it from any agent:

```console
$ skills add atvari-eu/skills@system-one -g
$ skills add atvari-eu/skills@auto-system-one -g
```
