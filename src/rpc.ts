// The decision-config RPC: the bridge between the plugin's two halves for
// /decision-models. The server half (src/index.ts) registers the methods over
// `ctx.rpc.register`; the TUI half (src/tui.ts, src/footer-decision-model.tsx)
// calls them through the generated client (`context.client.rpc(definition)`).
// The descriptor is shared so both sides agree on method names and shapes.
//
// `@opencode/plugin/rpc` is imported dynamically: on older hosts the module
// is absent, and the plain structural descriptor still works for
// register()/client.rpc(). Both loaders (server plugin loader and TUI plugin
// loader) resolve the import at runtime, so no build step is needed.
//
// Schema note: the deployment validates every method's OUTPUT with the same
// JSON Schema given below, so each returned object carries exactly the
// declared keys - optional fields are omitted rather than sent undefined.
// "method" property names are local: descriptor ids must not collide across
// plugins, so "decision-config" stays decision-specific.

import type { RouteStoreView, ToastFilters } from "./logic"

export const DECISION_RPC_ID = "decision-config"

/** What describe(sessionID?) returns: the base chain model, the session's
 * stored pin if any, and the picker's candidate ids with cached faults. */
export interface DecisionModelsInfo {
  base: string
  models: Array<{ id: string; name?: string; fault?: string; group?: string }>
  pick?: string
}

/** What a successful set/reset answer: ok=false carries the fault message
 * the deployment check produced, so the TUI can toast the reason. */
export interface DecisionSetResult {
  ok: boolean
  message?: string
}

/** What tuiOptions() returns: the plugin entry options the TUI half needs,
 * parsed by the server half with the pure parsers in logic.ts - the host
 * hands entry options to the server only, so the TUI half cannot read them
 * from its own (empty) context.options. The TUI re-parses the values with
 * the same parsers, so a malformed answer degrades to the defaults. */
export interface DecisionTuiOptions {
  sidebar: boolean
  /** Per-event toast floors, parsed by the server half with logic.ts's
   * parseToastFilters (keys are toast events; values are severity names,
   * `true`, or `false`). Empty when unconfigured. */
  toasts: ToastFilters
}

/** One registered routing entry's pool as /decision-status shows it: what the
 * config declared, what the sources contributed, what the review
 * disjointness subtracted, and what the session catalog currently accepts. */
export interface DecisionStatusPool {
  id: string
  review: boolean
  /** Picker title (name plus aliases). Optional for older hosts. */
  name?: string
  /** Pool cut ("1 popular + 1 value of the top 18", plus any opt-in slots),
   * present only for entries drawing the routing pool. */
  shape?: string
  enabled: boolean
  explicit: string[]
  sourced: string[]
  excluded: string[]
  usable: string[]
  fallback?: string
  /** Why the pool has no usable candidate (absent when it has one). */
  reason?: string
}

/** Live routing context for the session the panel was opened from. */
export interface DecisionStatusSession {
  /** The session's current chat model, `provider/id`. */
  model: string
  /** "model + effort", "model", "effort only", or "off". */
  routing: string
  /** Concrete `provider/id#variant` serving the turn when it differs from
   * the parked entry. UI-only; no transcript row is written for it. */
  routed?: string
  /** Picker id of the routing entry the session is parked on. */
  entry?: string
  entryTitle?: string
  /** The session's active agent id. */
  agent?: string
  /** The agent profile that applies to that agent, when one is configured. */
  profile?: string
}

/** How the last judged call authenticated. Provenance only, never material. */
export interface DecisionStatusAuth {
  source: "registry" | "cli-store" | "auth-json" | "none"
  type?: "key" | "oauth"
  /** OAuth session expiry, ISO timestamp, when the store exposes one. */
  expires?: string
}

/** The default cut's routing window ranked by each source axis, for the
 * status panel's expandable ranking. Each list is that window (the catalog
 * matched to the leaderboard, truncated to topK and context-floored, without
 * subtracting other cuts' picks) ordered by one axis: `cheap` by ascending real
 * cost, `popular` by public leaderboard position, `strong` by the same
 * window-relative benchmark scores the default cut compares, and `value` by
 * that score divided by real cost (models without benchmark evidence omitted).
 * `consentBlocked` lists the models the window excludes because the Console
 * would refuse them under the workspace's training switches. `routes` lists,
 * per routing entry, the models that entry can route to, for the panel's
 * mark. `disjoint` reports the effective `poolDisjoint` flag: review-kind
 * entries' models are excluded from the default cut only when it is on. */
export interface DecisionStatusRouteMark {
  /** Display title of the routing entry ("Auto", "Auto Review", …). */
  route: string
  /** Review-kind entry. With `poolDisjoint: true` its models are excluded
   * from the default cut; otherwise the pools may share models. */
  review: boolean
  models: string[]
}

export interface DecisionStatusRanking {
  /** The leaderboard fetch state behind the window. */
  source: "live" | "snapshot" | "none" | "unknown"
  cheap: string[]
  popular: string[]
  strong: string[]
  value: string[]
  routes: DecisionStatusRouteMark[]
  consentBlocked: string[]
  /** Effective `poolDisjoint` behind the route marks; absent (older
   * snapshots) counts as off. */
  disjoint?: boolean
}

/** One read-only snapshot for the /decision-status panel. */
export interface DecisionStatusInfo {
  /** Selected deployment (provider option text). */
  provider: string
  endpoint: string
  /** Chain default decision model. */
  model: string
  /** Session pin; the effective model is `pick || model`. */
  pick?: string
  catalog: "live" | "snapshot" | "none" | "unknown"
  /** Plugin version (best effort; "unknown" when no package.json is reachable). */
  version?: string
  /** Detected OpenCode host version, without the `opencode/` UA prefix. */
  host?: string
  /** The session this snapshot was taken for. */
  session?: DecisionStatusSession
  /** Credential provenance for the last resolved key. */
  auth?: DecisionStatusAuth
  health: {
    ok: boolean
    /** The chain member serving judgments; absent when none answers. */
    serving?: string
    /** Whether the primary itself has a ping verdict ("unchecked" vs "faulted"). */
    primaryChecked?: boolean
    /** The primary's fault; rides a faulted chain only. */
    fault?: string
    /** The decision-config event surface is available. */
    events: boolean
    /** When the cached deployment verdict was taken (ISO). */
    checkedAt?: string
  }
  models: Array<{ id: string; fault?: string; group?: string }>
  features: Array<{ name: string; state: string }>
  pools: DecisionStatusPool[]
  /** Full ranking by each pool axis; absent when the session lists no
   * Console chat provider. */
  ranking?: DecisionStatusRanking
}

/** One screening verdict, sent server -> TUI over the `screen` event. This is
 * the UI-only channel: it feeds the verdict panel and the flagged/unsafe
 * toasts without writing anything to the session transcript. `error` carries
 * a failed screen (the TUI toasts the diagnostic; the result text stays
 * untouched for local tools). */
export interface DecisionScreenEvent {
  sessionID?: string
  /** Tool whose output was screened. */
  tool: string
  /** Deprecated display fallback for older TUI halves; `call || tool`. */
  label?: string
  verdict: "pass" | "flagged" | "unsafe" | "error"
  junk?: number
  injection?: number
  secret?: number
  note?: string
  /** The tool call that triggered the screen (command, URL, path), capped and
   * redacted server-side. Never the screened result text. */
  call?: string
  /** Anomaly-only preview of the screened result, redacted and capped. Pass
   * verdicts never carry content. */
  preview?: string
}

const STRING = { type: "string" }
const NUMBER = { type: "number" }
/** A parsed toast floor: a severity name, `true` (every severity), or
 * `false` (never). The server only ever sends parsed values. */
const TOAST_FILTER_VALUE = {
  anyOf: [{ type: "boolean" }, { type: "string", enum: ["info", "success", "warning", "error"] }],
}

const methods = {
  describe: {
    input: {
      type: "object",
      properties: { sessionID: STRING },
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        base: STRING,
        pick: STRING,
        models: {
          type: "array",
          items: {
            type: "object",
            properties: { id: STRING, name: STRING, fault: STRING, group: STRING },
            required: ["id"],
            additionalProperties: false,
          },
        },
      },
      required: ["base", "models"],
      additionalProperties: false,
    },
  },
  set: {
    input: {
      type: "object",
      properties: { sessionID: STRING, model: STRING },
      required: ["sessionID", "model"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: { ok: { type: "boolean" }, message: STRING },
      required: ["ok"],
      additionalProperties: false,
    },
  },
  reset: {
    input: {
      type: "object",
      properties: { sessionID: STRING },
      required: ["sessionID"],
      additionalProperties: false,
    },
    output: {
      // DecisionSetResult like `set`: ok=false carries the fault message.
      type: "object",
      properties: { ok: { type: "boolean" }, message: STRING },
      required: ["ok"],
      additionalProperties: false,
    },
  },
  status: {
    input: {
      type: "object",
      properties: { sessionID: STRING },
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        provider: STRING,
        endpoint: STRING,
        model: STRING,
        pick: STRING,
        catalog: { type: "string", enum: ["live", "snapshot", "none", "unknown"] },
        version: STRING,
        host: STRING,
        session: {
          type: "object",
          properties: {
            model: STRING,
            routing: STRING,
            routed: STRING,
            entry: STRING,
            entryTitle: STRING,
            agent: STRING,
            profile: STRING,
          },
          required: ["model", "routing"],
          additionalProperties: false,
        },
        auth: {
          type: "object",
          properties: {
            source: { type: "string", enum: ["registry", "cli-store", "auth-json", "none"] },
            type: { type: "string", enum: ["key", "oauth"] },
            expires: STRING,
          },
          required: ["source"],
          additionalProperties: false,
        },
        health: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            serving: STRING,
            primaryChecked: { type: "boolean" },
            fault: STRING,
            events: { type: "boolean" },
            checkedAt: STRING,
          },
          required: ["ok", "events"],
          additionalProperties: false,
        },
        models: {
          type: "array",
          items: {
            type: "object",
            properties: { id: STRING, name: STRING, fault: STRING, group: STRING },
            required: ["id"],
            additionalProperties: false,
          },
        },
        features: {
          type: "array",
          items: {
            type: "object",
            properties: { name: STRING, state: STRING },
            required: ["name", "state"],
            additionalProperties: false,
          },
        },
        pools: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: STRING,
              review: { type: "boolean" },
              name: STRING,
              shape: STRING,
              enabled: { type: "boolean" },
              explicit: { type: "array", items: STRING },
              sourced: { type: "array", items: STRING },
              excluded: { type: "array", items: STRING },
              usable: { type: "array", items: STRING },
              fallback: STRING,
              reason: STRING,
            },
            required: ["id", "review", "enabled", "explicit", "sourced", "excluded", "usable"],
            additionalProperties: false,
          },
        },
        ranking: {
          type: "object",
          properties: {
            source: { type: "string", enum: ["live", "snapshot", "none", "unknown"] },
            cheap: { type: "array", items: STRING },
            popular: { type: "array", items: STRING },
            strong: { type: "array", items: STRING },
            value: { type: "array", items: STRING },
            routes: {
              type: "array",
              items: {
                type: "object",
                properties: { route: STRING, review: { type: "boolean" }, models: { type: "array", items: STRING } },
                required: ["route", "review", "models"],
                additionalProperties: false,
              },
            },
            consentBlocked: { type: "array", items: STRING },
            disjoint: { type: "boolean" },
          },
          required: ["source", "cheap", "popular", "strong", "value", "routes", "consentBlocked"],
          additionalProperties: false,
        },
      },
      required: ["provider", "endpoint", "model", "catalog", "health", "models", "features", "pools"],
      additionalProperties: false,
    },
  },
  configFault: {
    input: { type: "object", properties: {}, additionalProperties: false },
    output: {
      type: "object",
      properties: {
        fault: {
          type: "object",
          properties: { fingerprint: STRING, message: STRING, at: STRING },
          required: ["fingerprint", "message"],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  /** Late-subscriber replay for the `entries` event: the registered routing
   * refs as `providerID/modelID|key`, queryable whenever a TUI (re)connects. */
  entryRefs: {
    input: { type: "object", properties: {}, additionalProperties: false },
    output: {
      type: "object",
      properties: { refs: { type: "array", items: STRING } },
      required: ["refs"],
      additionalProperties: false,
    },
  },
  /** The resolved TUI-relevant options (`sidebar`, `toasts`), parsed by the
   * server half: the host hands plugin entry options to the server only, so
   * the TUI half reads them here instead of from its empty context.options. */
  tuiOptions: {
    input: { type: "object", properties: {}, additionalProperties: false },
    output: {
      type: "object",
      properties: {
        sidebar: { type: "boolean" },
        toasts: {
          type: "object",
          properties: {
            screen: TOAST_FILTER_VALUE,
            error: TOAST_FILTER_VALUE,
            config: TOAST_FILTER_VALUE,
            warning: TOAST_FILTER_VALUE,
            scrub: TOAST_FILTER_VALUE,
            approval: TOAST_FILTER_VALUE,
          },
          additionalProperties: false,
        },
      },
      required: ["sidebar", "toasts"],
      additionalProperties: false,
    },
  },
}

/** Events emitted by the server half. `screen` is the transcript-free UI
 * transport (pass verdicts, panel history, anomalies' toasts); nothing here
 * is a session message. */
const events = {
  screen: {
    schema: {
      type: "object",
      properties: {
        sessionID: STRING,
        label: STRING,
        tool: STRING,
        verdict: { type: "string", enum: ["pass", "flagged", "unsafe", "error"] },
        junk: NUMBER,
        injection: NUMBER,
        secret: NUMBER,
        note: STRING,
        call: STRING,
        preview: STRING,
      },
      required: ["tool", "verdict"],
      additionalProperties: false,
    },
  },
  /** UI-only signal for the concrete model a routed turn is using. The
   * session stays on its pick, so native model-switched rows are rare; this
   * event carries the resolved model and effort to the footer and status.
   * An empty `model` clears the session's stored view on stand-down. */
  route: {
    schema: {
      type: "object",
      properties: {
        sessionID: STRING,
        model: STRING,
        variant: STRING,
        entry: STRING,
      },
      required: ["model"],
      additionalProperties: false,
    },
  },
  /** UI-only publication of every registered routing-entry ref (the legacy
   * picker entries plus the per-provider shadow entries). Each item is
   * `providerID/modelID|key`. Lets the TUI footer label a parked session
   * without a route event (fresh start, wake). Re-sent on registry changes. */
  entries: {
    schema: {
      type: "object",
      properties: { refs: { type: "array", items: STRING } },
      required: ["refs"],
      additionalProperties: false,
    },
  },
  error: {
    schema: {
      type: "object",
      properties: {
        sessionID: STRING,
        message: STRING,
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  config: {
    schema: {
      type: "object",
      properties: {
        message: STRING,
        fingerprint: STRING,
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  warning: {
    schema: {
      type: "object",
      properties: {
        sessionID: STRING,
        message: STRING,
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  scrub: {
    schema: {
      type: "object",
      properties: {
        sessionID: STRING,
        kind: { type: "string", enum: ["tool", "prompt"] },
        tool: STRING,
        hits: NUMBER,
      },
      required: ["kind", "hits"],
      additionalProperties: false,
    },
  },
  approval: {
    schema: {
      type: "object",
      properties: {
        sessionID: STRING,
        action: STRING,
        outcome: { type: "string", enum: ["allow", "ask", "deny", "gate", "fail"] },
        resource: STRING,
        verdict: STRING,
        confidence: NUMBER,
        // The read-only fast path marker: the TUI's audit panel labels it
        // "read-only fast-path (no judgment)" from this field.
        readonly: { type: "boolean" },
        reason: STRING,
      },
      required: ["action", "outcome"],
      additionalProperties: false,
    },
  },
  /** UI-only pending-permission ring feed for the decision sidebar: the host
   * asked a prompt (`phase: "asked"`, action plus the redacted, elided
   * resource) or answered it (`phase: "replied"`). Resolution outcomes stay on
   * the `approval` event; nothing here is a transcript row. */
  permission: {
    schema: {
      type: "object",
      properties: {
        phase: { type: "string", enum: ["asked", "replied"] },
        requestID: STRING,
        sessionID: STRING,
        action: STRING,
        resource: STRING,
      },
      required: ["phase", "requestID"],
      additionalProperties: false,
    },
  },
  /** UI-only usage feed for the decision sidebar: one judgment served per
   * event (a cache hit is a judgment too), latency riding fresh calls only.
   * Totals accumulate TUI-side in a memory store; nothing here persists. */
  usage: {
    schema: {
      type: "object",
      properties: {
        sessionID: STRING,
        latency: NUMBER,
        kind: { type: "string", enum: ["shell", "file", "other"] },
      },
      additionalProperties: false,
    },
  },
}

/** Builds the descriptor, with the host's Rpc.define when it resolves (so
 * the runtime owns the shape validation) and the raw structural descriptor
 * otherwise. */
export async function makeDecisionRpc(): Promise<unknown> {
  let define: ((definition: unknown) => unknown) | undefined = undefined
  try {
    const mod: any = await import("@opencode/plugin/rpc")
    if (mod?.Rpc && typeof mod.Rpc.define === "function") define = mod.Rpc.define
  } catch {
    // older host without the rpc module: the structural descriptor still
    // works for register()/client.rpc()
  }
  const definition = { id: DECISION_RPC_ID, methods, events }
  return define ? define(definition) : definition
}

/** TUI half helper: the decision-config subclient over the CLI plugin's generated
 * client, or undefined when the host has no rpc surface. Failures degrade to
 * undefined rather than throw - /decision-models toasts instead. */
export async function decisionRpcClientOf(context: any): Promise<any | undefined> {
  try {
    const client: any = context?.client
    if (!client || typeof client.rpc !== "function") return undefined
    const definition = await makeDecisionRpc()
    if (!definition) return undefined
    return client.rpc(definition)
  } catch {
    return undefined
  }
}

export interface DecisionEventSubscription {
  /** True when the host exposes the RPC event surface. */
  active: boolean
  dispose: () => void
}

/** TUI/GUI helper: subscribe to the decision-config events. Re-call it after
 * `server.connected` - `ctx.client` changes when the server restarts and the
 * old subscriptions go stale. Handler exceptions are swallowed so one bad
 * payload never tears down the rest. */
export async function subscribeDecisionEvents(
  context: any,
  handlers: Record<string, (data: any) => void>,
): Promise<DecisionEventSubscription> {
  const stops: Array<() => void> = []
  try {
    const decision = await decisionRpcClientOf(context)
    const on = decision?.events?.on
    if (typeof on !== "function") return { active: false, dispose: () => {} }
    for (const [name, handler] of Object.entries(handlers)) {
      const stop = on.call(decision.events, name, (event: any) => {
        try {
          handler(event?.data)
        } catch {}
      })
      if (typeof stop === "function") stops.push(stop)
    }
    return {
      active: true,
      dispose: () => {
        for (const stop of stops) {
          try {
            stop()
          } catch {}
        }
      },
    }
  } catch {
    for (const stop of stops) {
      try {
        stop()
      } catch {}
    }
    return { active: false, dispose: () => {} }
  }
}

// The TUI reactive store shape behind the footer marker and the picker (the
// label store of the prompt footer status slot): the base chain model plus
// one optional pin per session ("" means "checked, no pin" so an unknown
// session can stay unlabeled until its describe returns).
export interface DecisionModelStore {
  base?: string
  sessions?: Record<string, string>
}

export const DECISION_MODEL_STORE_KEY = "decision-model-label"

// The TUI reactive store shape behind the picker's favorites: the picker refs
// (bare ids from a flat "models" option or "<provider>/<id>" grouped refs)
// starred with the dialog's ctrl+f action, listed under a Favorites section
// like the built-in /models picker.
export interface DecisionFavoritesStore {
  favorites?: string[]
}

export const DECISION_FAVORITES_STORE_KEY = "decision-model-favorites"

// Recently pinned decision models, newest first (bounded by the picker).
// Shared like the favorites list, so every TUI instance shows the same Recent
// section and a pick made here appears there on the next open.
export interface DecisionRecentStore {
  ids?: string[]
}

export const DECISION_RECENT_STORE_KEY = "decision-model-recent"

// TUI-local view of the concrete model serving each routed session. Filled by
// the server's `route` event; the footer reads it instead of native
// model-switched rows, which now only appear when routing changes provider.
// The session-entry shape is the shared host-free RouteStoreView (logic.ts),
// which the sidebar reads too; entryRefs is this store's addition.
export interface DecisionRouteStore extends RouteStoreView {
  /** Registered routing-entry refs from the server's `entries` event, keyed
   * `providerID/modelID` → entry key. Lets the footer label a parked session
   * before any route event arrives. */
  entryRefs?: Record<string, string>
}

export const DECISION_ROUTE_STORE_KEY = "decision-routed-model"

// One-time migration of server-side durable state from the old `jev-*` keys.
// The plugin id stays `atvari.jev`, so this runs in the same storage scope as
// the legacy values. Fixed keys are copied by name; dynamic keys (session pins
// and project grants) are found by prefix scan. New state always wins: an old
// blob is dropped once handled, so clearing a new key cannot resurrect it.
export const LEGACY_MIGRATION_MARK = "decision-legacy-migration-v1"

export async function migrateLegacyStorage(storage: any): Promise<void> {
  if (typeof storage?.get !== "function" || typeof storage?.set !== "function") return
  try {
    if ((await storage.get(LEGACY_MIGRATION_MARK)) === true) return
  } catch {
    return
  }

  const fixed: Array<[string, string]> = [
    ["jev-model-label", DECISION_MODEL_STORE_KEY],
    ["jev-model-favorites", DECISION_FAVORITES_STORE_KEY],
    ["jev-model-recent", DECISION_RECENT_STORE_KEY],
    ["jev-routed-model", DECISION_ROUTE_STORE_KEY],
    ["jev-audit", "decision-audit"],
    ["jev-audit-view", "decision-audit-view"],
    ["jev-status", "decision-status"],
    ["jev-status-rank", "decision-status-rank"],
    ["jev-config-fault-shown", "decision-config-fault-shown"],
    ["jev-init-fault", "decision-init-fault"],
    ["jev-approval-stats", "decision-approval-stats"],
    ["jev-decision-catalog", "decision-catalog"],
    ["jev-leaderboard", "decision-leaderboard"],
    ["jev-benchmarks", "decision-benchmarks"],
  ]
  const prefixes: Array<[string, string]> = [
    ["jev-model-pin/", "decision-model-pin/"],
    ["jev-approval-grants/", "decision-approval-grants/"],
  ]

  const move = async (oldKey: string, newKey: string): Promise<void> => {
    if ((await storage.get(newKey)) !== undefined) {
      await storage.remove?.(oldKey)
      return
    }
    const old = await storage.get(oldKey)
    if (old === undefined) return
    await storage.set(newKey, old)
    await storage.remove?.(oldKey)
  }

  let failed = false
  for (const [oldKey, newKey] of fixed) {
    try {
      await move(oldKey, newKey)
    } catch {
      failed = true
    }
  }
  if (typeof storage.scan !== "function") {
    // Without a prefix scan the dynamic keys cannot be found here; the pin
    // and grant lookup paths read the legacy key on a miss instead. Do not
    // mark the migration done so fixed keys are retried next setup too.
    failed = true
  } else {
    for (const [oldPrefix, newPrefix] of prefixes) {
      try {
        let after: string | undefined
        do {
          const page = await storage.scan({ prefix: oldPrefix, ...(after ? { after } : {}), limit: 100 })
          for (const entry of page.entries) {
            await move(entry.key, newPrefix + entry.key.slice(oldPrefix.length))
          }
          after = page.next
        } while (after)
      } catch {
        failed = true
      }
    }
  }
  if (!failed) {
    try {
      await storage.set(LEGACY_MIGRATION_MARK, true)
    } catch {
      // Without a marker, a later setup retries the copy; harmless.
    }
  }
}
