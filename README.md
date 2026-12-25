# OpenCode plugin for decision models

An [OpenCode](https://opencode.ai) plugin that wires decision-model judgments - System One, with Jev as the default model - into OpenCode automatically, with no companion skill and no prompt plumbing.

A **decision model** answers typed questions about content with calibrated probabilities instead of generating text. **System One** is the decision-model family this plugin speaks today, and **Jev** (`opencode-go/jev-1.16`, with `opencode` as a fall-back provider) is its default model - point it at any decision model the host serves per deployment (`model` option, `DECISION_MODEL`) or per session (`/decision-models`); older hosts and the direct route need a System One endpoint. Tool and command names use `decision_` / `decision-` prefixes whatever model judges. The plugin puts those judgments at the judgment-shaped moments of an agent session:

| Feature | What it does | Default |
| --- | --- | --- |
| **Screening** | Tool results are checked for junk and prompt injection before they enter context; unsafe content is withheld (fail-closed). `webfetch` and `websearch` by default, every tool optional. | on |
| **Secret scrubbing** | Known secret formats (`sk-…`, `ghp_…`, PEM keys, JWTs, …) are redacted from tool inputs and prompts - deterministic regex, never a model call. | on |
| **Judgment tools** | The agent gets `decision_judge`, `decision_judge_many`, and `decision_screen` for verification, ranking, bounded choices, and scoring, with a durable answer cache. | on |
| **Commands** | `/decision-screen`, `/decision-done-check`, `/decision-compact`, `/decision-approval-stats`, `/decision-models`, the `/decision-audit` panel with screen verdicts and judged-event diagnostics, and the `/decision-status` panel. | on |
| **Model routing** | Before a turn, the decision model picks the model and reasoning effort it runs on. Engages on the `Auto` or `Auto Review` picker entry and stays armed on the resulting pick; agent profiles tune `plan` and `explore` turns. The resting model keeps its place and its effort level shows `auto`, so routing is visible in the picker; a manual model pick turns it off, and on a hand-picked model with `effort.mode: "always"` selecting a concrete effort level does too. The resolved model and effort show in the footer and `/decision-status`. | Auto and Review on; effort: pair |
| **Done-check** | At session idle, a completion probe notices if the agent stopped early - capped per user message and per session, silent when the turn is done. | off |
| **Semantic search** | `decision_find` answers "where is this *discussed*?" - a decision-model cascade over the codebase for questions grep cannot phrase. | on |
| **Approvals** | Permission requests are vetted (reversible? on-task? harmful?): routine work auto-runs, clearly harmful work is refused, you see only the uncertain middle. | on |
| **Auto-answer questions** | The agent's `question` prompts are answered by the decision model instead of waiting for you, with a configurable `minConfidence` bar. | on |
| **Compaction** | Context compaction keeps, truncates, or drops each tool call by decision-model verdict instead of summarizing - user and assistant text stays verbatim. | on |
| **Decision sidebar** | A read-only, session-scoped summary in the host sidebar slot - health/model, pinned usage stats, route, pending approvals, and the judged feed. | off |

Clean verdicts cost nothing: a passing screen, a delegated approval, or a likely-done probe writes nothing to the transcript and stays UI-only.

## Requirements

- [OpenCode 2](https://opencode.ai/v2/docs)
- Access to a decision-model deployment; the plugin speaks the System One interface. With the default Console endpoint, credentials resolve per call from your `opencode auth login` session, then the legacy auth store. Other deployments resolve from full `<provider>/<id>` refs through your OpenCode provider config, which also passes the credential (`settings.apiKey`). Paid models bill the responsible deployment's account (402 on empty funds; a configured fallback model on its own ref's deployment may still be tried).
- No specific model provider is required; the plugin only adds tools and guards around your existing setup.

Direct deployments are ping-verified at plugin start while hosts that serve a model through their decision API verify it on the first judged call, and a fault that leaves no usable judgment model (chain primary and fallbacks alike) fails every judged feature closed. `/decision-models` offers the decision models OpenCode registers from providers the host still serves; `enabled_providers` / `provider.use` hides a denied provider's models there, using the location-scoped provider registry as the authoritative gate (a decidable model catalog of all types can only narrow it), while an undecidable registry fails open. On OpenCode 2.2.0+ judgments go through the host's decision API (all decision protocols), with a per-process fallback to the plugin's own System One transport if the host API's shape changes. Details: [Provider & credentials](docs/provider.md).

## Install

Add the plugin to `plugins` in `opencode.json(c)` - global (`~/.config/opencode/opencode.jsonc`) or per project (`opencode.json(c)` / `.opencode/opencode.json(c)`).

### From GitHub (recommended)

```console
$ opencode plugin add github:atvari-eu/opencode-decisions
```

Installs it globally under CLI management (`opencode plugin list` to inspect, `opencode plugin update` to pull new commits). Pin a fixed revision by appending a full commit hash (`#<hash>`). Restart a running OpenCode afterwards (`opencode service restart`) so the shared service picks it up.

### Local checkout (also for development)

```jsonc
// opencode.json(c)
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "/absolute/path/to/opencode-decisions" }
  ],
}
```

Point `package` at the checkout root (the directory containing `package.json`); OpenCode loads the entrypoint from its `exports`.

### Nix / home-manager

Pin the repository and copy the entrypoint to a stable path:

```nix
# in your home-manager configuration (e.g. home.nix)
opencode-decisions = pkgs.fetchFromGitHub {
  owner = "atvari-eu";
  repo = "opencode-decisions";
  rev = "<pin>";
  hash = "<pin-hash>";
};

home.file.".config/opencode/opencode-decisions/index.ts".source =
  "${opencode-decisions}/src/index.ts";
```

```jsonc
// opencode.json(c)
{
  "plugins": [
    { "package": "~/.config/opencode/opencode-decisions" }
  ],
}
```

## Configuration

Screening, scrubbing, the judgment tools (including `decision_find`), approvals, compaction, and the commands run out of the box. Everything below is optional; turn a part off with the object form (`"screen": { "enabled": false }`). Approvals and compaction also accept a bare `false` (`"approvals": false`, `"compaction": false`) as an opt-out.

```jsonc
// opencode.json(c)
{
  "plugins": [
    {
      "package": "github:atvari-eu/opencode-decisions",
      "options": {
        "model": "opencode-go/jev-1.16",         // judgment model (default: opencode-go/jev-1.16, or DECISION_MODEL)
        "fallbacks": ["opencode/jev-1.16"],      // optional retry chain; each ref uses its own deployment
        "fallbackCooldownMs": 3600000,           // 1 h; 0 retries the failed model on the next call
        "fallbackNotify": true,                  // false silences the "using fallback" warning
        "routes": {                    // routing meta models (default + review are built in)
          "default": {
            "candidates": ["openrouter/anthropic/claude-3.5-haiku", "anthropic/claude-sonnet-4"],
            "fallback": "openrouter/anthropic/claude-3.5-haiku",
            "minConfidence": 0.6
          },
          "review": {                  // on by default; this pins its pool
            "candidates": ["anthropic/claude-opus-4"],
            "fallback": "anthropic/claude-opus-4"
          }
        },
        "agents": {                    // per-agent routing stance (build/plan/explore are built in)
          "review": { "criteria": "@review", "effort": { "min": "medium" } }
        },
        "effort": { "mode": "pair" },  // pair mode by default; "always" also routes hand-picked models
        "doneCheck": { "auto": true }, // idle completion probe
        "find": { "enabled": true },   // semantic code search (on by default; false removes it)
        "autoAnswers": { "minConfidence": 0.75 }, // auto-answer bar for two-option questions; scales with wider ones
        "approvals": true,             // vetted permission requests (on by default; false opts out)
        "compaction": { "mode": "replace" } // on by default; false or enabled:false opts out
      },
    },
  ],
}
```

| Option | Default | Docs |
| --- | --- | --- |
| `screen` | on | [Screening](docs/screening.md) |
| `scrub` | on | [Screening](docs/screening.md) |
| `tools` | on | [Tools & commands](docs/tools.md) |
| `commands` | on | [Tools & commands](docs/tools.md) |
| `cache` | on | [Tools & commands](docs/tools.md) |
| `model` | `DECISION_MODEL` env / `opencode-go/jev-1.16` | [Provider](docs/provider.md) |
| `fallbacks` | none | [Provider](docs/provider.md#judgment-model-fallbacks) |
| `fallbackCooldownMs` | `3600000` (1 h) | [Provider](docs/provider.md#judgment-model-fallbacks) |
| `fallbackNotify` | `true` | [Provider](docs/provider.md#judgment-model-fallbacks) |
| `routes` | `{ "default": {}, "review": {} }`; extra keys become picker entries; each entry's pool cut inlines under `pool` | [Model routing](docs/routing.md) |
| `poolProviders` | every enabled provider (`["opencode-go"]` restricts auto routing to listed providers; alias `poolProvider`) | [Model routing](docs/routing.md) |
| `poolDisjoint` | `false` (`true` keeps review pools disjoint from Auto) | [Model routing](docs/routing.md) |
| `benchmarkViews` | `6` (common benchmark views compared by the strong and value axes) | [Model routing](docs/routing.md) |
| `agents` | `{ "build": {}, "plan": {}, "explore": {} }`; extra keys become agent profiles | [Model routing](docs/routing.md#agent-profiles) |
| `auto` | deprecated alias for `routes` | [Model routing](docs/routing.md) |
| `effort` | `{ "mode": "pair" }` | [Model routing](docs/routing.md) |
| `cacheTtlMs` | `300000` (5 min), `0` disables | [Prompt-cache stickiness](docs/routing.md#prompt-cache-stickiness) |
| `doneCheck` | off | [Done-check](docs/done-check.md) |
| `find` | on | [Semantic search](docs/find.md) |
| `autoAnswers` | on | [Auto-answer questions](docs/question-auto-answer.md) |
| `approvals` | on (`false` opts out) | [Approvals](docs/approvals.md) |
| `compaction` | on (`false` or `{ "enabled": false }` opts out) | [Compaction](docs/compaction.md) |
| `sidebar` | off (`true` or `{ "enabled": true }` opts in) | [The decision sidebar](docs/tools.md#the-decision-sidebar) |
| `toasts` | `error` floor for every event | [Event toasts](docs/tools.md#event-toasts-toasts) |

## Guarantees

- **Fail-closed**: a missing credential, judge failure, timeout, or malformed answer never produces a "successful" judgment. Faults surface as toasts, never as a silently guessed endpoint or a fallback between deployments. The optional model `fallbacks` chain stays on one deployment and only advances on retryable failures (rate limits, funds, outages); credential, gate, and unknown-model faults surface immediately.
- Secret scrubbing is deterministic regex, applied to screening, tool inputs, prompts, and compaction state alike.
- The cache stores answers and usage only - never the judged content.
- User prompt text is never edited for instructions (scrub aside); guidance lives in the tool descriptions.
- Compaction never rewrites user/assistant text and never applies partial decisions.
- Approvals never override configured deny rules; automatic decisions are an explicit delegation, bounded by deterministic gates.
- With `poolDisjoint: true`, `Auto Review` never routes to a model in `Auto`'s pool: overlapping candidates, pool picks, and fallbacks are filtered before the review question is built. The default (`false`) lets the two pools share a model, so the strongest, most-used, or best-value pick can serve both entries.

## Documentation

| Page | Covers |
| --- | --- |
| [Screening & scrubbing](docs/screening.md) | screen modes, thresholds, secret formats |
| [Judgment tools & commands](docs/tools.md) | the three tools, the answer cache, commands, `/decision-audit`, `/decision-status`, the decision sidebar |
| [Model routing](docs/routing.md) | the `Auto` entry, effort routing, candidate sources |
| [Done-check](docs/done-check.md) | the idle completion probe |
| [Semantic search](docs/find.md) | semantic code search |
| [Auto-answer questions](docs/question-auto-answer.md) | decision-model answers to `question` calls, confidence bar |
| [Approvals](docs/approvals.md) | vetted permissions, gates, the host/plugin permission split |
| [Compaction](docs/compaction.md) | decision-model compaction, modes, idle triggers |
| [Provider & credentials](docs/provider.md) | deployments, credential chains, error surfacing |

For other agents (no plugin), the standalone `jev` CLI plus the portable skills in [`atvari-eu/skills`](https://github.com/atvari-eu/skills) are the path - see [docs/tools.md#skills](docs/tools.md#skills).

Architecture and decision history for contributors live in [DESIGN.md](DESIGN.md).

## License

[MIT](LICENSE) © [atvari GmbH](https://atvari.eu)

---

<a href="https://atvari.eu/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://atvari.eu/images/logo-white.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://atvari.eu/images/logo.svg">
    <img src="https://atvari.eu/images/logo.svg" alt="atvari" width="180">
  </picture>
</a>

**Need help with Rust, Nix, or Cloud?**
[atvari](https://atvari.eu/) offers consulting and contracting for
Rust, Nix/NixOS, and cloud engineering. [Get in touch.](https://atvari.eu/contact/)
