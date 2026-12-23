# Provider & credentials

Judgments run on a decision-model deployment. On OpenCode 2.2.0+ the plugin delegates them to the host's `experimental.generate.decisions` API, which knows every decision model OpenCode serves and speaks its protocol (System One, OpenAI Decisions, Cloudflare Run, Google Decisions) using the host's own credentials. `/decision-models` lists those models from the host's decision-model registry, limited to providers the host still serves: a provider denied by `enabled_providers` or a `provider.use` policy is not offered (bare refs count as `opencode`). The location-scoped provider registry is authoritative, a decidable model catalog of all types can only narrow it, and an undecidable registry fails open. A model with no active host credential is still listed but fails closed when judged.

There is no `provider` plugin option: the model id carries the deployment. On older hosts, or if a host response no longer matches the expected shape, the plugin permanently falls back to its own direct System One transport for that process: full refs resolve through the provider registry and bare ids use the Console route. A real judgment failure (refusal, credential rejection, provider error) never triggers that fallback.

- **Full refs** (`<provider>/<id>`) are resolved through the live OpenCode provider registry. A provider declared in `opencode.json(c)` supplies `settings.baseURL`; the plugin joins it with `/systemone` (appended unless already present) and uses the models whose `type` is `decision`. Its `settings.apiKey` (optionally `"apiKey": "{env:VAR}"`) is the credential. Custom local deployments work this way with no plugin option to keep in sync:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "local": {
      "name": "Local",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:8080/v1", "apiKey": "anything" },
      "models": {
        "Laya-421M": { "name": "Laya 421M", "type": "decision" },
        "Kev-4B": { "name": "Kev 4B", "type": "decision" }
      }
    }
  },
  "plugins": [
    {
      "package": "github:atvari-eu/opencode-decisions",
      "options": { "model": "local/Laya-421M" }
    }
  ]
}
```

Decision models are discovered from the provider registry and the models.dev `type=decision` catalog; a config change is picked up on the next registry read (the picker and each judged call re-read it). A provider with no resolvable credential is still listed, but its judged calls fail closed. A `baseURL` that still contains an unresolved `${VAR}` env placeholder is skipped for direct System One resolution; a host decision model with that id may still be judged through the host API when the host exposes one. `type: "decision"` also keeps a decision-only model out of OpenCode's own `/models` chat picker. Picker section headers use each provider's own display name from the registry (for example "OpenCode API" and "OpenCode Go"), falling back to the decision catalog's provider name, then the provider id.

- **`opencode`** and **`opencode-go`** are the built-in Console profiles. Their System One route comes from the decision catalog (baked product route as last resort), not from the chat `baseURL`.
- **Bare ids** judge on the default Console deployment.

Anything else is a fault: an unregistered provider id, unreachable endpoint, or unverifiable model fails all judged features closed with the deployment's own diagnostic, never a silently guessed endpoint and never a fallback to another provider.

## Judgment model fallbacks

`fallbacks` is an ordered list of model ids tried when a judged call fails with a retryable error. Every entry runs on the deployment its ref resolves to:

```jsonc
{ "options": { "model": "opencode/jev-1.13-free", "fallbacks": ["opencode-go/jev-1.16"] } }
```

- The chain is the effective primary (a `/decision-models` session pin, else `model` / `DECISION_MODEL` / the baked default) followed by the fallbacks, trimmed and de-duplicated in order.
- Each fallback is ping-verified at startup and skipped when it does not answer. A credential, gate, no-endpoint, or transport-level outage fault on the primary is deployment-wide and skips those pings; a 5xx outage or a slow-model timeout stays per-model. A model that fails retryably during a judged call is demoted for the configured cooldown.
- `fallbackCooldownMs` sets that demotion window in milliseconds: default `3600000` (1 h), `0` retries the failed model on the next judged call, and values above `86400000` are clamped to 24 h. Invalid values keep the default. The cooldown is in-memory and resets on reload/restart.
- Only retryable failures advance: 402, 408/425/429, 5xx/outage, and network or timeout errors. 401 credential rejection, 403 gate, unknown-model diagnostics, and caller aborts surface immediately.
- When a fallback answers, one warning per session and model pair names it, delivered through the `decision-config` event surface (hosts without it see the console log only). If the whole chain fails, the primary's diagnostic surfaces.
- `fallbackNotify` (default `true`) controls that warning. Set it to `false` to silence only the "using fallback" notice; the console log and chain-exhausted error toasts remain, and `/decision-status` names the serving model.
- `/decision-models` still pins the session's primary; the configured fallbacks remain behind it.

## Credentials

Resolved per deployment from the provider id (the key is never logged or persisted):

1. **The provider registry** - the provider record's `settings.apiKey`, with `{env:VAR}` templates resolved against the OpenCode server's environment. This is the operator's own configuration for exactly that provider, so it outranks the shared stores.
2. **The OpenCode CLI credential store** - an API key or active OAuth session; Console profiles read the single `opencode` integration, configured provider ids read their own integration (`opencode auth login <provider-id>`). Re-read once when the endpoint rejects a cached key as expired/revoked/invalid. Host `credential.updated` / `credential.switched` events also clear the cached store entry immediately after a `/connect` or login change.
3. **The legacy auth store** (`~/.local/share/opencode/auth.json`) - V1 installs and hand-planted keys; the V2 CLI no longer updates it.

- `DECISION_MODEL` sets the default judgment model (`opencode-go/jev-1.16`; `opencode/jev-1.16` is the pay-as-you-go Console fall-back); the plugin's `model` option wins over the env, the env over the default. `fallbacks` extends that default into an ordered chain.
- A missing key or failed call never produces a "successful" judgment: screen marks `unavailable`, tools throw.
- **Long context**: the TypeSafe limit raise is a per-request header (`TypeSafe-Danger-Zone-Long-Context`), which the host decision API cannot send. Large judgments therefore use the direct System One transport when the model ref has a System One endpoint and a credential; a catalog-only model cannot serve a long-context judgment and fails closed. Operators who need long context on a host-delegated model can set that header globally in `opencode.json(c)` provider `headers`, at the cost of enabling it for every call.
- Endpoint diagnostics surface as themselves: 401 = credential rejection, 402 = lack of funds, 403 = pairing or free-tier gate. Each fallback entry uses its own ref's deployment and credentials; the chain never silently jumps to a deployment no ref names. A local server that ignores authentication still needs a `settings.apiKey` value (any non-empty placeholder) for judged calls.

## Deployment verification & errors

Direct deployments are ping-checked at plugin start; each fallback member is ping-checked too, and the chain is healthy while any member answers. A model the host decision API serves is verified on the first judged call instead, on that same transport, so a setup-time direct ping cannot fault it. Picks in `/decision-models` are ping-verified with the same check, so a typo dies in the dialog rather than on the next judged call. A fault that leaves no usable member fails every judged feature closed until the plugin restarts with a working config; the primary's diagnostic is the one surfaced. A changed fault surfaces one `[decision-config-error]` toast per config change.

Failed judged calls surface `[decision-error]` toasts (per-call rows on hosts without an event surface). Actionable classes keep a stable remedy title - missing credential, 401 key rejection, 402, 403, wrong model, free-tier restriction - while anything else shows the flattened failure text. The same title repeats at most once per 60 s per session. Routing, effort, and local-tool screening failures surface the same way.
