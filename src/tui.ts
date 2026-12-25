// TUI half of the plugin: turns the server plugin's "[decision-error] …"
// synthetic rows into the same top-corner error toasts OpenCode shows for
// its own failures, and its "[decision-config-error] …" init-fault rows into a
// once-per-config-change toast (same mark-rows channel, own layer). The
// server posts one row per failed decision call (see src/index.ts surfaceDecision) -
// every failure toasts, on purpose; the config layer is the only cadence
// that keeps a dedupe gate.
//
// Also composes the audit panel (src/audit-panel.tsx, solid JSX - the TUI
// loader compiles TSX with its Solid transform) and the prompt-footer
// markers. /decision-audit is the one event panel: /decision-screen-history retired
// into its screen filter. The screen verdicts still toast here.
//
// Also drives /decision-models (switch the decision model for the
// current session): the dialog calls the server half through the decision-config
// rpc (src/rpc.ts), which verifies every pick with the init ping before
// storing the pin. The prompt-footer marker for the active model renders in
// src/footer-decision-model.tsx.
//
// Kept import-free: this module is loaded by the TUI plugin runtime, whose
// own `@opencode/plugin/tui` re-exports pull solid-js in. A structural shape
// (id + setup, exactly what the runtime validates) avoids that dependency.
import {
  DECISIONS_ERROR_MARK,
  DECISION_CONFIG_ERROR_MARK,
  SCREEN_NOTICE_MARK,
  SIDEBAR_FEED_STORE_KEY,
  SIDEBAR_PENDING_STORE_KEY,
  SIDEBAR_USAGE_STORE_KEY,
  createPendingRing,
  decisionModelTag,
  favoritesFirst,
  feedRingAdd,
  parseScreenNotice,
  parseSidebarEnabled,
  parseToastFilters,
  pickerSearchHits,
  screenEventItemOf,
  sidebarFeedEntryOf,
  sidebarUsageEmpty,
  toggleFavoriteRef,
  toastVisible,
  usageAdd,
  usageKindAdd,
  type ScreenVerdictItem,
  type SidebarFeedStore,
  type SidebarPendingStore,
  type SidebarUsage,
  type ToastEvent,
  type ToastLevel,
} from "./logic"
import {
  decisionRpcClientOf,
  subscribeDecisionEvents,
  DECISION_FAVORITES_STORE_KEY,
  DECISION_MODEL_STORE_KEY,
  DECISION_RECENT_STORE_KEY,
  DECISION_ROUTE_STORE_KEY,
  type DecisionFavoritesStore,
  type DecisionModelStore,
  type DecisionRecentStore,
  type DecisionRouteStore,
  type DecisionTuiOptions,
} from "./rpc"
import { AUDIT_STORE_KEY, appendAudit, auditEntryOf, type AuditEntry, type AuditKind } from "./audit"
import { legacySeededStore } from "./tui-legacy-store"
import { STATUS_STORE_KEY, type StatusStore } from "./status"
// Static imports: the TUI loader compiles these TSX modules with its Solid
// transform. Dynamic `import("./…tsx")` is resolved by Bun instead, which
// cannot see the runtime-provided `solid-js` ("Cannot find package
// 'solid-js'"). Static imports also let one module graph share the host's
// Solid instance.
import auditPanel from "./audit-panel.tsx"
import statusPanel, { statusRefresh } from "./status-panel.tsx"
import footerMarker from "./footer-marker.tsx"
import footerModel, { sessionHolder } from "./footer-decision-model.tsx"
import sidebarPanel from "./sidebar.tsx"
import { showModelsDialog } from "./models-dialog.tsx"

interface ToastOptions {
  readonly title?: string
  readonly message: string
  readonly variant?: "info" | "success" | "warning" | "error"
  readonly duration?: number
  readonly sessionID?: string
}

type SelectAction = {
  readonly bind: string
  readonly title: string
  readonly side?: "left" | "right"
} & (
  | {
      /** Unavailable while no option is selected (the picker's favorite). */
      readonly selection?: "required"
      readonly onTrigger: (value: string | undefined) => void | Promise<void>
    }
  | {
      /** "none" keeps the dialog open for follow-ups (the picker's reset). */
      readonly selection: "none"
      readonly onTrigger: () => void | Promise<void>
    }
)

interface SelectOptions {
  readonly title: string
  readonly placeholder?: string
  readonly current?: string
  /** Own matching and order (favorites first); absent keeps the host search. */
  readonly search?: (query: string, options: readonly any[]) => readonly any[]
  readonly options: ReadonlyArray<{
    readonly title: string
    readonly value: string
    readonly description?: string
    readonly category?: string
    /** Host DialogSelect fields passed through by dialog.select at runtime. */
    readonly footer?: string
    readonly footerColor?: unknown
    readonly searchDescription?: string
    readonly searchFooter?: string
  }>
  readonly actions?: ReadonlyArray<SelectAction>
}

interface TuiContext {
  /** The plugin entry's options as delivered to the TUI half - which the host
   * leaves empty (entry options reach the server half only). The TUI-relevant
   * values (`sidebar`, `toasts`) are resolved from the server over the
   * decision-config rpc (`tuiOptions`), not read from here. */
  readonly options?: Readonly<Record<string, any>>
  readonly data: {
    readonly on: (
      type: string,
      handler: (event: { readonly text?: unknown; readonly sessionID?: unknown }) => void,
    ) => () => void
  }
  /** Host-owned reactive store: `[value, update]`, same shape the panels use.
   * Declared here because an undeclared member falls back to the index
   * signature below and loses the generic, which breaks `store<T>(...)`. */
  readonly storage: {
    store<T>(key: string, options: { initial: T; key?: string }): [T, (updater: (draft: T) => void) => void]
    memory<T>(key: string, options: { initial: T }): [T, (updater: (draft: T) => void) => void]
  }
  readonly keymap: {
    readonly layer: (input: any) => any
    readonly shortcuts: (id: string) => string[]
  }
  readonly ui: {
    readonly toast: {
      readonly show: (options: ToastOptions) => void
    }
    /** Host panel registry; the commands that use it are registered only
     * where the surface exists, so it is declared non-optional here. */
    readonly panel: {
      readonly open: (name: string) => void
      readonly close?: () => void
      readonly current?: () => { readonly name?: string } | undefined
    }
    /** Host versions with the model-style picker dialog (optional surface;
     * /decision-models toasts the remedy when missing). */
    readonly dialog?: {
      /** Resolves the picked option's value, or undefined on Escape/clear. */
      readonly select?: (options: SelectOptions) => Promise<string | undefined>
      /** Force-closes an open dialog (resolves a pending select). */
      readonly clear?: () => void
    }
  }
  /** Host versions that expose generated rpc clients (optional surface) -
   * the how /decision-models reaches the server half; see src/rpc.ts. */
  readonly client?: {
    readonly rpc?: (definition: unknown) => {
      readonly describe?: (input: { sessionID?: string }) => Promise<any>
      readonly set?: (input: { sessionID: string; model: string }) => Promise<any>
      readonly reset?: (input: { sessionID: string }) => Promise<any>
      readonly tuiOptions?: (input: Record<string, never>) => Promise<any>
    }
  }
}

export default {
  // Stable TUI id: the durable store is scoped to it, so this keeps the old
  // `jev` namespace and its saved stores reachable after the terminology rename.
  id: "atvari.jev.tui",
  async setup(context: TuiContext & Record<string, any>) {
    const cleanups: Array<() => void | Promise<void>> = []
    // -- resolved TUI-relevant options --
    // The host hands plugin entry options to the server half only - this
    // half's `context.options` is empty there - so the server parses
    // `sidebar` and `toasts` with the same pure parsers and this half reads
    // the resolved values over the decision-config rpc (`tuiOptions`), once
    // the connection is up (resolveTuiOptions below, retried on
    // server.connected). Fail closed: until a resolution succeeds the
    // defaults hold (sidebar off, toast floors as if unconfigured).
    let toastFilters = parseToastFilters(undefined)
    let sidebarEnabled = false
    const shouldToast = (event: ToastEvent, severity: ToastLevel): boolean =>
      toastVisible(toastFilters, event, severity)
    // -- status toasts --
    // Primary channel: the server half's RPC events (transcript-free):
    //   error   failed judged call (one per 60 s window per title)
    //   config  init deployment fault, once per changed config
    //   scrub   secret-like tokens removed from a prompt/tool input (counts only)
    //   approval permission resolution (deny/gate/fail toast; allow/ask quiet)
    // Legacy/fallback: the corresponding "[decision-…]" synthetic rows on hosts
    // without the event surface. Subscriptions are re-established on
    // `server.connected` because ctx.client changes when the server restarts.
    const shownConfig = legacySeededStore<{ message: string }>(
      context,
      "decision-config-fault-shown",
      "jev-config-fault-shown",
      { message: "" },
    )
    // One config toast per fault message, across live events, the startup RPC
    // replay, and legacy rows.
    const showConfigFault = (message: unknown): void => {
      const text = typeof message === "string" ? message.trim() : ""
      if (!text) return
      try {
        if (shownConfig[0]?.message === text) return
        shownConfig[1]((draft: { message: string }) => {
          draft.message = text
        })
      } catch {}
      if (!shouldToast("config", "error")) return
      context.ui.toast.show({
        title: "decision config",
        message: text,
        variant: "error",
        duration: 20_000,
      })
    }

    // Screen verdicts still toast here; the durable history lives in the
    // shared audit ring below, not a separate store.
    const showScreenVerdict = (item: ScreenVerdictItem): void => {
      if (item.verdict === "pass") return
      // A configured `toasts.screen` floor filters by verdict severity; the
      // toast itself always keeps that severity.
      const severity: ToastLevel =
        item.verdict === "unsafe" || item.verdict === "error" ? "error" : "warning"
      if (!shouldToast("screen", severity)) return
      if (item.verdict === "error") {
        context.ui.toast.show({
          title: "decision-screen",
          message: `screen unavailable: ${item.note ?? item.label}`,
          variant: severity,
          duration: 10_000,
        })
        return
      }
      context.ui.toast.show({
        title: "decision-screen",
        message: `${item.verdict}: ${item.label}${item.junk !== undefined || item.injection !== undefined ? ` (junk=${item.junk ?? "?"} injection=${item.injection ?? "?"})` : ""}`,
        variant: severity,
        duration: 10_000,
      })
    }

    const auditStore = legacySeededStore<{ items: AuditEntry[] }>(context, AUDIT_STORE_KEY, "jev-audit", {
      items: [],
    }, { key: "id" })
    // Same memory entry audit-panel.tsx reads. Opening the panel clears a
    // previous selection so it starts following the newest row.
    const auditView = context.storage.memory<{
      filter: AuditKind | "all"
      expanded: Record<string, boolean>
      selected?: string
    }>("decision-audit-view", { initial: { filter: "all", expanded: {} } })
    // Concrete model/effort of the last routed turn, keyed by session. UI-only
    // (footer + status): no transcript row is written for a normal route.
    const routeStore = context.storage.memory<DecisionRouteStore>(DECISION_ROUTE_STORE_KEY, {
      initial: { sessions: {} },
    })
    // Sidebar-only state (src/sidebar.tsx reads all three): the pending-permission
    // ring fed by `permission` events, the judged feed fed by `screen` +
    // `approval` events, and the per-process judgment usage totals fed by
    // `usage` events. Memory stores - nothing persists, a TUI restart starts
    // them empty. Opt-in (`sidebar: true`, resolved via the `tuiOptions` rpc):
    // wireSidebar() creates them on the first successful resolution; with the
    // option off (the default) none exist, so no sidebar store, ring, timer,
    // or slot claim is wired at all. The handlers below reach them through
    // these bindings (optional-chained), so they no-op until wired.
    let pendingStore: [SidebarPendingStore, (updater: (draft: SidebarPendingStore) => void) => void] | undefined
    let feedStore: [SidebarFeedStore, (updater: (draft: SidebarFeedStore) => void) => void] | undefined
    let usageStore: [SidebarUsage, (updater: (draft: SidebarUsage) => void) => void] | undefined
    let pendingRing: ReturnType<typeof createPendingRing> | undefined
    const recordAudit = (kind: AuditKind, data: any): void => {
      const entry = auditEntryOf(kind, data)
      if (!entry) return
      try {
        auditStore[1]((draft: { items: AuditEntry[] }) => {
          const last = draft.items[draft.items.length - 1]
          // Reconnect/config replay can repeat the same fault; keep one row.
          if (kind === "config" && last?.kind === "config" && last.summary === entry.summary) return
          draft.items = appendAudit(draft.items, entry)
        })
      } catch {}
      // The sidebar's judged feed mirrors every screen verdict and approval
      // resolution (pass included) from the same events - a UI-only memory
      // ring, never an extra audit row and never a transcript write. The
      // projection (call/resource + the authoritative `judged` flag) lives in
      // sidebarFeedEntryOf; verdict scores and reason tags never ride it. The
      // usage kind counters are fed by the `usage` event alone, not here.
      if (kind === "screen" || kind === "approval") {
        try {
          const feedEntry = sidebarFeedEntryOf(entry)
          if (feedEntry) {
            feedStore?.[1]?.((draft: SidebarFeedStore) => {
              draft.entries = feedRingAdd(draft.entries, feedEntry)
            })
          }
        } catch {}
      }
    }

    // The sidebar's health refresh hook, called by the `usage` handler on
    // every served judgment; a no-op while the sidebar is off (assigned in
    // wireSidebar below, where the debounced scheduler lives).
    let noteJudgmentServed: (sessionID?: string) => void = () => {}

    // The decision-config subclient, built once and reused by every consumer
    // (the tuiOptions resolver, refreshStatus, the picker commands): the
    // descriptor construction resolves @opencode/plugin/rpc when the host has
    // it; failure degrades to undefined and the commands toast the remedy.
    let cachedRpc: any | undefined
    let rpcChecked = false
    const rpcOf = async (): Promise<any | undefined> => {
      if (!rpcChecked) {
        rpcChecked = true
        cachedRpc = await decisionRpcClientOf(context)
      }
      return cachedRpc
    }

    const statusHandlers: Record<string, (data: any) => void> = {
      screen: (data) => {
        recordAudit("screen", data)
        const item = screenEventItemOf(data)
        if (item) showScreenVerdict(item)
      },
      entries: (data) => {
        if (!Array.isArray(data?.refs)) return
        try {
          routeStore[1]?.((draft: DecisionRouteStore) => {
            const refs: Record<string, string> = {}
            for (const raw of data.refs) {
              if (typeof raw !== "string") continue
              const sep = raw.indexOf("|")
              if (sep <= 0) continue
              refs[raw.slice(0, sep)] = raw.slice(sep + 1)
            }
            draft.entryRefs = refs
          })
        } catch {}
      },
      route: (data) => {
        const sid = typeof data?.sessionID === "string" ? data.sessionID : ""
        if (!sid) return
        const model = typeof data?.model === "string" ? data.model : ""
        try {
          routeStore[1]?.((draft: DecisionRouteStore) => {
            const sessions = { ...(draft.sessions ?? {}) }
            if (!model) delete sessions[sid]
            else {
              sessions[sid] = {
                model,
                ...(typeof data.variant === "string" ? { variant: data.variant } : {}),
                ...(typeof data.entry === "string" ? { entry: data.entry } : {}),
              }
              // Long-lived TUI processes see many sessions; keep the map bounded.
              const ids = Object.keys(sessions)
              for (const old of ids.slice(0, Math.max(0, ids.length - 1000))) delete sessions[old]
            }
            draft.sessions = sessions
          })
        } catch {}
      },
      error: (data) => {
        recordAudit("error", data)
        const message = typeof data?.message === "string" ? data.message : ""
        if (!message) return
        if (!shouldToast("error", "error")) return
        context.ui.toast.show({
          title: "decision",
          message,
          variant: "error",
          duration: 10_000,
          ...(typeof data?.sessionID === "string" ? { sessionID: data.sessionID } : {}),
        })
      },
      config: (data) => {
        recordAudit("config", data)
        showConfigFault(data?.message)
      },
      warning: (data) => {
        recordAudit("warning", data)
        const message = typeof data?.message === "string" ? data.message : ""
        if (!message) return
        if (!shouldToast("warning", "warning")) return
        context.ui.toast.show({
          title: "decision warning",
          message,
          variant: "warning",
          duration: 12_000,
          ...(typeof data?.sessionID === "string" ? { sessionID: data.sessionID } : {}),
        })
      },
      scrub: (data) => {
        recordAudit("scrub", data)
        const hits = typeof data?.hits === "number" ? data.hits : 0
        if (hits <= 0) return
        if (!shouldToast("scrub", "warning")) return
        const where = data.kind === "prompt" ? "the prompt" : (data.tool ?? "a tool input")
        context.ui.toast.show({
          title: "decision scrub",
          message: `removed ${hits} secret-like token(s) from ${where}`,
          variant: "warning",
          duration: 8_000,
          ...(typeof data?.sessionID === "string" ? { sessionID: data.sessionID } : {}),
        })
      },
      approval: (data) => {
        recordAudit("approval", data)
        const outcome = typeof data?.outcome === "string" ? data.outcome : ""
        // Auto-allow/ask are the quiet, delegated path; refusals and
        // judgment failures are the ones a human needs to see.
        if (outcome !== "deny" && outcome !== "gate" && outcome !== "fail") return
        if (!shouldToast("approval", outcome === "fail" ? "warning" : "error")) return
        const action = typeof data.action === "string" ? data.action : "permission"
        const resource = typeof data.resource === "string" && data.resource ? ` ${data.resource}` : ""
        context.ui.toast.show({
          title: "decision approval",
          message: `${outcome === "fail" ? "judgment failed" : outcome === "gate" ? "gated" : "denied"}: ${action}${resource}`,
          variant: outcome === "fail" ? "warning" : "error",
          duration: 10_000,
          ...(typeof data?.sessionID === "string" ? { sessionID: data.sessionID } : {}),
        })
      },
      // Sidebar feeds (src/sidebar.tsx reads the stores below): the pending
      // ring from the server's generalized permission bus, and the per-process
      // judgment usage totals. UI-only, never audit rows, never transcripts.
      // The ring factory prunes expired entries on every write and schedules
      // the expiry of the oldest live one, so a missed reply clears on
      // schedule even with no further feed event.
      permission: (data) => {
        const phase = typeof data?.phase === "string" ? data.phase : ""
        const requestID = typeof data?.requestID === "string" ? data.requestID : ""
        if (!requestID) return
        if (phase === "asked") {
          pendingRing?.add({
            requestID,
            sessionID: typeof data?.sessionID === "string" ? data.sessionID : "",
            action: typeof data?.action === "string" ? data.action : "",
            resource: typeof data?.resource === "string" ? data.resource : "",
            at: Date.now(),
          })
        } else if (phase === "replied") {
          pendingRing?.remove(requestID)
        }
      },
      usage: (data) => {
        // Fail closed: only a finite, non-negative latency counts (a cache
        // hit carries none and still increments the count - it is a judgment
        // served). `kind` rides the calls that classify into a usage bucket
        // (screen verdicts, approval resolutions); internal judgments (done-
        // check, compaction, question auto-answers, find/judge) carry none
        // and feed the total only. This handler is the sole writer of the
        // usage totals - the audit ring no longer touches the kind counters.
        const latency =
          typeof data?.latency === "number" && Number.isFinite(data.latency) && data.latency >= 0
            ? data.latency
            : undefined
        const kind = data?.kind === "shell" || data?.kind === "file" || data?.kind === "other" ? data.kind : undefined
        try {
          usageStore?.[1]?.((draft: SidebarUsage) => {
            let next = usageAdd(draft, latency)
            if (kind) next = usageKindAdd(next, kind)
            draft.judgments = next.judgments
            draft.latencies = next.latencies
            draft.byKind = next.byKind
          })
        } catch {}
        // A served judgment proves the chain serves: hand it to the sidebar's
        // refresh hook (a no-op while the sidebar is off).
        noteJudgmentServed(typeof data?.sessionID === "string" ? data.sessionID : undefined)
      },
    }

    let rpcEventsActive = false
    let stopStatusEvents: (() => void) | undefined
    // Late-subscriber replay: the init fault is persisted server-side; this
    // also covers a TUI that started after the live config event.
    const refreshConfigFault = async (): Promise<void> => {
      try {
        const decision = await decisionRpcClientOf(context)
        const status = await decision?.configFault?.({})
        if (status?.fault?.message) {
          recordAudit("config", status.fault)
          showConfigFault(status.fault.message)
        }
        // Replay the routing-entry registry too: a TUI that starts (or
        // reconnects) after the server published `entries` would otherwise
        // have no entryRefs for the footer fallback.
        const refs = await decision?.entryRefs?.({})
        if (Array.isArray(refs?.refs)) {
          const parsed: Record<string, string> = {}
          for (const raw of refs.refs) {
            if (typeof raw !== "string") continue
            const sep = raw.indexOf("|")
            if (sep <= 0) continue
            parsed[raw.slice(0, sep)] = raw.slice(sep + 1)
          }
          routeStore[1]?.((draft: DecisionRouteStore) => {
            draft.entryRefs = parsed
          })
        }
      } catch {}
    }
    const connectStatus = async (): Promise<void> => {
      stopStatusEvents?.()
      const sub = await subscribeDecisionEvents(context, statusHandlers)
      stopStatusEvents = sub.dispose
      rpcEventsActive = sub.active
      await refreshConfigFault()
    }
    await connectStatus()
    cleanups.push(() => stopStatusEvents?.())
    // A server restart gives the TUI a new ctx.client; old subscriptions are
    // stale. Re-attach on the reconnect event and replay the config fault. The
    // sidebar's slot claim is re-established here too (the panels re-subscribe
    // via connectStatus; the sidebar claim/timer/stores are re-wired because the
    // option resolution is already settled and only the wiring went stale).
    try {
      const stopServer = context.data.on("server.connected", () => {
        void connectStatus()
        void resolveTuiOptions()
        void reattachSidebar()
      })
      cleanups.push(stopServer)
    } catch {}

    const unlisten = context.data.on("session.synthetic", (event) => {
      const text = typeof event?.text === "string" ? event.text : ""
      if (text.startsWith(DECISION_CONFIG_ERROR_MARK)) {
        // Dedupe against the event/RPC replay: one config toast per message.
        const message = text.slice(DECISION_CONFIG_ERROR_MARK.length)
        recordAudit("config", { message })
        showConfigFault(message)
        return
      }
      if (text.startsWith(SCREEN_NOTICE_MARK)) {
        // Legacy rows only; the event channel carries this on current hosts.
        if (rpcEventsActive) return
        const item = parseScreenNotice(text)
        if (item) {
          // Keep the session so the sidebar feed's session match works on
          // hosts without the event surface (the legacy row carries none).
          recordAudit("screen", typeof event?.sessionID === "string" ? { ...item, sessionID: event.sessionID } : item)
          showScreenVerdict(item)
        }
        return
      }
      if (!text.startsWith(DECISIONS_ERROR_MARK)) return
      // The event already toasted this failure on hosts that emit it.
      if (rpcEventsActive) return
      const message = text.slice(DECISIONS_ERROR_MARK.length)
      recordAudit("error", {
        message,
        ...(typeof event?.sessionID === "string" ? { sessionID: event.sessionID } : {}),
      })
      if (!shouldToast("error", "error")) return
      context.ui.toast.show({
        title: "decision",
        message,
        variant: "error",
        duration: 10_000,
        ...(typeof event?.sessionID === "string" ? { sessionID: event.sessionID } : {}),
      })
    })
    cleanups.push(unlisten)

    // -- status panel: one read-only snapshot of the plugin --
    // The snapshot itself comes from the server half (decision-config rpc.status):
    // deployment health, picker candidates, enabled features, both routing
    // pools. tui.ts owns the fetch and writes the durable store;
    // status-panel.tsx renders it and asks for a refresh through
    // `statusRefresh`.
    let statusPanelLoaded = false
    let statusPanelError = ""
    try {
      const statusCleanup = await statusPanel.setup(context)
      cleanups.push(statusCleanup)
      statusPanelLoaded = true
    } catch (err) {
      statusPanelError = String((err as Error)?.message ?? err)
      console.log(`[decision] tui: status panel unavailable: ${statusPanelError}`)
    }

    const statusStore = legacySeededStore<StatusStore>(context, STATUS_STORE_KEY, "jev-status", {
      status: null,
      at: 0,
    })
    const writeStatus = (mutation: (draft: StatusStore) => void): void => {
      try {
        statusStore[1]?.((draft: StatusStore) => mutation(draft))
      } catch {}
    }

    const currentSessionID = (): string | undefined => {
      const fromSlot = sessionHolder?.current
      if (typeof fromSlot === "string" && fromSlot) return fromSlot
      try {
        const route: any = (context as any).ui?.router?.current?.()
        if (typeof route?.sessionID === "string" && route.sessionID) return route.sessionID
        if (typeof route?.data?.sessionID === "string" && route.data.sessionID) return route.data.sessionID
      } catch {}
      return undefined
    }

    let statusBusy = false
    // A refresh arriving while one is in flight is queued, not dropped: a
    // session switch mid-fetch would otherwise never land its snapshot. The
    // wrapper keeps "requested with no session" distinct from "no request" -
    // a bare `undefined` cannot tell those apart.
    let pendingStatusRequest: { forSession?: string } | undefined
    // `forSession` overrides the session the snapshot is fetched for: the
    // sidebar slot renders one session's summary and knows its own
    // sessionID; the command path passes nothing and rides currentSessionID().
    const refreshStatus = async (forSession?: string): Promise<void> => {
      if (statusBusy) {
        pendingStatusRequest = { forSession }
        return
      }
      statusBusy = true
      writeStatus((draft) => {
        draft.fetching = true
        draft.error = undefined
      })
      try {
        const decision = await rpcOf()
        if (!decision?.status) {
          writeStatus((draft) => {
            draft.fetching = false
            draft.error =
              "status unavailable - this host has no decision-config rpc; restart OpenCode on a current version"
          })
          return
        }
        const sessionID = forSession ?? currentSessionID()
        const snapshot = await decision.status(sessionID ? { sessionID } : {})
        writeStatus((draft) => {
          draft.status = snapshot ?? null
          draft.at = Date.now()
          draft.fetching = false
          draft.error = undefined
        })
      } catch (err) {
        writeStatus((draft) => {
          draft.fetching = false
          draft.error = String((err as Error)?.message ?? err)
        })
      } finally {
        statusBusy = false
        // Drain the latest queued request now that the slot is free.
        const pending = pendingStatusRequest
        pendingStatusRequest = undefined
        if (pending) void refreshStatus(pending.forSession)
      }
    }
    statusRefresh.current = () => {
      void refreshStatus()
    }
    cleanups.push(() => {
      statusRefresh.current = undefined
    })

    // -- audit panel: all UI-only RPC events in one log --
    let auditPanelLoaded = false
    let auditPanelError = ""
    try {
      const auditCleanup = await auditPanel.setup(context)
      cleanups.push(auditCleanup)
      auditPanelLoaded = true
    } catch (err) {
      auditPanelError = String((err as Error)?.message ?? err)
      console.log(`[decision] tui: audit panel unavailable: ${auditPanelError}`)
    }

    // -- decision sidebar: session summary in the host sidebar slot --
    // Opt-in (`sidebar: true`, off by default): wireSidebar() runs on the
    // first successful tuiOptions resolution that reports it on, so with the
    // option off this never runs - no sidebar store, ring, timer, or slot
    // claim is wired at all. Pure renderer (src/sidebar.tsx): tui.ts owns the
    // feeds above and passes the route store in; the sidebar module neither
    // imports ./rpc nor subscribes. onSession rides the slot's render callback:
    // the sidebar's session changed, so refresh the status snapshot for it
    // (debounced).
    let sidebarWired = false
    // The current wiring's teardown (slot-claim unregistration + ring dispose +
    // timer clear). One global cleanup disposes it at TUI teardown; re-attach on
    // server.connected swaps it, so the cleanup array never grows with reconnects.
    let sidebarTeardown: (() => void) | undefined
    cleanups.push(() => sidebarTeardown?.())
    const wireSidebar = async (): Promise<void> => {
      if (sidebarWired) return
      sidebarWired = true
      const teardown: Array<() => void> = []
      sidebarTeardown = () => {
        for (const step of teardown) step()
      }
      pendingStore = context.storage.memory<SidebarPendingStore>(SIDEBAR_PENDING_STORE_KEY, {
        initial: { entries: [] },
      })
      feedStore = context.storage.memory<SidebarFeedStore>(SIDEBAR_FEED_STORE_KEY, {
        initial: { entries: [] },
      })
      usageStore = context.storage.memory<SidebarUsage>(SIDEBAR_USAGE_STORE_KEY, {
        initial: sidebarUsageEmpty(),
      })
      // The ring's writes prune expired entries and (re)schedule a one-shot
      // prune for the oldest live entry's expiry, so a missed reply clears on
      // schedule even while the sidebar sits idle (no feed event needed).
      pendingRing = createPendingRing({
        read: () => {
          try {
            return pendingStore?.[0]?.entries ?? []
          } catch {
            return []
          }
        },
        write: (entries) => {
          try {
            pendingStore?.[1]?.((draft: SidebarPendingStore) => {
              draft.entries = entries
            })
          } catch {}
        },
        now: () => Date.now(),
        schedule: (delayMs, fire) => setTimeout(fire, delayMs),
        clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
      })
      teardown.push(() => pendingRing?.dispose())
      // The sidebar's health section populates without opening
      // /decision-status: one debounced fetch at startup (in case the host does
      // not render the slot until the sidebar is shown), plus one per session
      // switch via the sidebar's onSession wiring below.
      const SIDEBAR_REFRESH_DEBOUNCE_MS = 250
      let sidebarRefreshTimer: ReturnType<typeof setTimeout> | undefined
      const scheduleSidebarRefresh = (sessionID?: string): void => {
        if (sidebarRefreshTimer) clearTimeout(sidebarRefreshTimer)
        sidebarRefreshTimer = setTimeout(() => {
          sidebarRefreshTimer = undefined
          void refreshStatus(sessionID)
        }, SIDEBAR_REFRESH_DEBOUNCE_MS)
      }
      // The refresh hook the `usage` handler calls: a served judgment is
      // serving evidence, so while the snapshot still reads unhealthy a
      // debounced refresh converges the health line. Debounce = latest wins
      // within the window; a refresh arriving mid-fetch is queued behind the
      // in-flight one (never dropped), so a session switch always lands.
      noteJudgmentServed = (sessionID?: string): void => {
        try {
          const snap = statusStore[0]?.status
          if (snap && snap.health && snap.health.ok !== true) {
            scheduleSidebarRefresh(sessionID)
          }
        } catch {}
      }
      teardown.push(() => {
        if (sidebarRefreshTimer) clearTimeout(sidebarRefreshTimer)
        sidebarRefreshTimer = undefined
        noteJudgmentServed = () => {}
      })
      scheduleSidebarRefresh()
      try {
        const sidebarCleanup = await sidebarPanel.setup(context, {
          routeStore,
          onSession: (sessionID: string) => scheduleSidebarRefresh(sessionID),
        })
        teardown.push(sidebarCleanup)
      } catch (err) {
        console.log(`[decision] tui: decision sidebar unavailable: ${String((err as Error)?.message ?? err)}`)
      }
    }

    // Dispose the current sidebar wiring (slot-claim unregistration + ring +
    // timer), then re-establish it. Idempotent: the sidebarWired guard plus the
    // teardown swap mean a reconnect never leaves a duplicate claim, store, or
    // timer. The memory stores are keyed, so re-wiring re-reads them (pending
    // ring, usage totals, and the collapse state survive the reconnect).
    const disposeSidebar = (): void => {
      sidebarTeardown?.()
      sidebarTeardown = undefined
      sidebarWired = false
    }
    const reattachSidebar = async (): Promise<void> => {
      if (!sidebarEnabled) return
      disposeSidebar()
      await wireSidebar()
    }

    // Resolve the server-side TUI-relevant options over the cached rpc client
    // (`tuiOptions`), bounded by a timeout and retried on server.connected
    // until the first success. Fail closed: no surface, a timeout, a failure,
    // or a malformed answer leaves the defaults in place (sidebar off, toast
    // floors as if unconfigured) and retries on the next reconnect. On the
    // first success, apply the resolved values and wire the sidebar when on.
    const TUI_OPTIONS_TIMEOUT_MS = 2_000
    let tuiOptionsResolved = false
    const resolveTuiOptions = async (): Promise<void> => {
      if (tuiOptionsResolved) return
      try {
        const decision = await rpcOf()
        const tui = decision?.tuiOptions
        if (typeof tui !== "function") return
        const raw = await new Promise<any>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("tuiOptions timeout")), TUI_OPTIONS_TIMEOUT_MS)
          tui({}).then(
            (value: any) => {
              clearTimeout(timer)
              resolve(value)
            },
            (err: unknown) => {
              clearTimeout(timer)
              reject(err)
            },
          )
        })
        if (!raw || typeof raw !== "object") return
        toastFilters = parseToastFilters((raw as DecisionTuiOptions).toasts)
        sidebarEnabled = parseSidebarEnabled((raw as DecisionTuiOptions).sidebar)
        tuiOptionsResolved = true
        if (sidebarEnabled) await wireSidebar()
      } catch {
        // Fail closed: keep the defaults; server.connected retries.
      }
    }
    await resolveTuiOptions()

    // /decision-audit: open the event log. Always registered, so the command exists
    // even if the TSX panel failed to load (it then toasts why).
    const unlayer = context.keymap.layer(() => ({
      mode: "global",
      commands: [
         {
          id: "decision.audit",
          title: "Decision event audit",
          description: "Open the Decision RPC event log (screen, errors, config, scrub, approvals)",
          group: "decision",
          palette: true,
          slash: { name: "decision-audit" },
          run: () => {
            if (!auditPanelLoaded) {
              context.ui.toast.show({
                title: "decision",
                message: auditPanelError
                  ? `audit panel unavailable: ${auditPanelError}`
                  : "audit panel unavailable - check the TUI log for the load error",
                variant: "warning",
                duration: 10_000,
              })
              return
            }
            const current = context.ui.panel?.current?.()
            if (current?.name === "decision-audit") {
              context.ui.panel.close?.()
              return
            }
            auditView[1]((draft) => {
              draft.selected = undefined
            })
            context.ui.panel.open("decision-audit")
          },
        },
        {
          id: "decision.status",
          title: "Decision plugin status",
          description:
            "Open the status panel: decision model, session routing and agent, candidates, routing pools, deployment health and credentials, enabled features, recent event severity",
          group: "decision",
          palette: true,
          slash: { name: "decision-status" },
          run: () => {
            if (!statusPanelLoaded) {
              context.ui.toast.show({
                title: "decision",
                message: statusPanelError
                  ? `status panel unavailable: ${statusPanelError}`
                  : "status panel unavailable - check the TUI log for the load error",
                variant: "warning",
                duration: 10_000,
              })
              return
            }
            const current = context.ui.panel?.current?.()
            if (current?.name === "decision-status") {
              context.ui.panel.close?.()
              return
            }
            // Fetch before opening so the panel never flashes "no snapshot".
            void refreshStatus()
            context.ui.panel.open("decision-status")
          },
        },
        {
          id: "decision.model",
          title: "Switch decision model",
          description:
            "Pin the decision model for this session; every pick is verified against the deployment first. Opens the model picker directly, like /models.",
          group: "decision",
          palette: true,
          // No arguments: pressing enter on the autocomplete runs this
          // immediately (the host only keeps argument commands in the prompt),
          // and it deletes the typed "/decision-models" token first, so one enter
          // opens the picker - like the built-in /models.
          slash: { name: "decision-models" },
          run: (input?: unknown) => {
            // Hosts pass the trailing text as a string, an object shape, or
            // nothing (palette); all degrade to the dialog.
            const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined
            const text =
              typeof input === "string"
                ? input
                : typeof obj?.text === "string"
                  ? obj.text
                  : typeof obj?.arguments === "string"
                    ? obj.arguments
                    : typeof obj?.prompt === "string"
                      ? obj.prompt
                      : ""
            void runModelPicker(text)
          },
        },
      ],
    }))
    cleanups.push(unlayer)

    // -- prompt footer markers --
    // "(auto)" (the routing entry marker) plus "(decision:<model>)" (the active
    // decision model, src/footer-decision-model.tsx). Failure of one
    // marker module never hides the other.
    try {
      const markerCleanup = await footerMarker.setup(context)
      cleanups.push(markerCleanup)
    } catch (err) {
      console.log(`[decision] tui: footer marker unavailable: ${String((err as Error)?.message ?? err)}`)
    }
    // Also the picker's current-session source: the footer slot carries the
    // session id of the session on screen, which command runs do not receive.
    try {
      const modelCleanup = await footerModel.setup(context)
      cleanups.push(modelCleanup)
    } catch (err) {
      console.log(`[decision] tui: footer model marker unavailable: ${String((err as Error)?.message ?? err)}`)
    }

    // -- /decision-models: switch this session's decision model --
    //
    // Session-scoped like the native /models pick: it pins which decision
    // model decision's judged calls use in THIS session only, riding over the
    // configured chain (plugin "model" option / DECISION_MODEL). Every pick is
    // verified against the deployment by the server half (same ping the init
    // check runs) before it sticks; the picker's ctrl+r action clears the
    // pin. The footer marker updates instantly, so the model that actually
    // judges is always visible at the prompt.
    const labelStore = legacySeededStore<DecisionModelStore>(
      context,
      DECISION_MODEL_STORE_KEY,
      "jev-model-label",
      { sessions: {} },
    )
    // The picker's favorites (the dialog's ctrl+f action): one shared list of
    // picker refs, durable and synced across TUI instances like the labels.
    const favoritesStore = legacySeededStore<DecisionFavoritesStore>(
      context,
      DECISION_FAVORITES_STORE_KEY,
      "jev-model-favorites",
      { favorites: [] },
    )
    // The Recent section of the picker: the last few successful pins, newest
    // first. Shared like favorites so every TUI instance sees the same order.
    const recentStore = legacySeededStore<DecisionRecentStore>(
      context,
      DECISION_RECENT_STORE_KEY,
      "jev-model-recent",
      { ids: [] },
    )
    // Mirrors the pin into the footer label store; "" marks "no pin, shows
    // the chain model" so the slot never has to re-ask the server for it.
    const writeLabel = (sessionID: string, model: string): void => {
      try {
        labelStore[1]?.((draft: DecisionModelStore) => {
          draft.sessions = { ...(draft.sessions ?? {}), [sessionID]: model }
        })
      } catch {}
    }

    const toastOf = (message: string, variant: ToastOptions["variant"] = "info", duration = 8_000): void => {
      context.ui.toast.show({ title: "decision models", message, variant, duration })
    }
    const RPC_REMEDY =
      "/decision-models needs a newer OpenCode (plugin rpc unavailable) - set the plugin's model option or DECISION_MODEL instead"

    const applyPick = async (decision: any, sessionID: string, model: string): Promise<void> => {
      try {
        const res = await decision.set({ sessionID, model })
        if (res?.ok) {
          writeLabel(sessionID, model)
          try {
            recentStore[1]?.((draft: DecisionRecentStore) => {
              const rest = (draft.ids ?? []).filter((id) => id !== model)
              draft.ids = [model, ...rest].slice(0, 8)
            })
          } catch {}
          toastOf(`Decision model for this session: ${decisionModelTag(model)}`, "success")
        } else {
          toastOf(`${model}: ${res?.message ?? "unavailable - kept the previous model"}`, "error", 15_000)
        }
      } catch (err) {
        toastOf(`${model}: ${String((err as Error)?.message ?? err)}`, "error", 15_000)
      }
    }

    const resetPin = async (decision: any, sessionID: string): Promise<void> => {
      try {
        const res = await decision.reset({ sessionID })
        if (res?.ok) {
          writeLabel(sessionID, "")
          toastOf("Decision model cleared - this session rides the configured chain again", "success")
        } else {
          toastOf(`reset failed${res?.message ? `: ${res.message}` : ""}`, "error", 10_000)
        }
      } catch (err) {
        toastOf(`reset failed: ${String((err as Error)?.message ?? err)}`, "error", 10_000)
      }
    }

    let pickerBusy = false
    const PICK_RESET_ARG = /^(reset|clear|off)$/i
    const runModelPicker = async (arg: string): Promise<void> => {
      if (pickerBusy) return
      pickerBusy = true
      try {
        const decision = await rpcOf()
        if (!decision?.set || !decision?.reset || !decision?.describe) {
          toastOf(RPC_REMEDY, "warning", 20_000)
          return
        }
        const sessionID = currentSessionID()
        if (!sessionID) {
          toastOf("no active session - /decision-models pins the decision model per session", "warning", 12_000)
          return
        }
        const argTrim = String(arg ?? "").trim()
        if (PICK_RESET_ARG.test(argTrim)) {
          await resetPin(decision, sessionID)
          return
        }
        if (argTrim) {
          // Direct pick by id, for when the dialog is unavailable or scripting.
          await applyPick(decision, sessionID, argTrim)
          return
        }
        const dialog: any = (context as any).ui?.dialog
        // The live dialog needs only dialog.show; the static select is the
        // fallback for hosts that expose select without it.
        if (!dialog?.select && typeof dialog?.show !== "function") {
          toastOf("picker dialog unavailable - a newer OpenCode with the dialog show or select surface is needed to pick a model", "warning", 15_000)
          return
        }
        const info = await decision.describe({ sessionID })
        const models = (Array.isArray(info?.models) ? info.models : []).filter(
          (m: any) => m && typeof m.id === "string" && m.id.trim() !== "",
        )
        if (models.length === 0) {
          toastOf('no candidate models - configure the plugin\'s "models" option', "warning", 10_000)
          return
        }
        const pick = typeof info?.pick === "string" ? info.pick : ""
        const base = typeof info?.base === "string" ? info.base : ""
        // Pins carry a "<provider>/<id>" ref; the chain base is still a bare
        // id, so match it against the deployment's own section when there is
        // no pin and mark that row as current.
        const baseRef =
          models.find((m: any) => m.id === base)?.id ??
          (base ? models.find((m: any) => String(m.id).endsWith(`/${base}`))?.id : undefined)
        // A custom dialog is the only surface that can change rows and the
        // ctrl+f label while open. Hosts without dialog.show keep the static
        // select below as a fallback.
        if (typeof dialog?.show === "function") {
          const theme: any = (context as any).theme
          // The built-in picker resolves its colors from the dialog surface;
          // fall back to generic tokens on hosts that don't expose it.
          const surface: any =
            typeof theme?.surface === "function" ? theme.surface("dialog") : undefined
          const picked = await showModelsDialog(context, {
            models,
            favoritesStore,
            recentStore,
            current: pick || baseRef,
            canReset: !!pick,
            tokens: {
              muted: surface?.text?.muted ?? theme?.text?.muted,
              selected: surface?.text?.formfield?.selected ?? theme?.text?.formfield?.selected,
              text: surface?.text?.base ?? theme?.text?.base,
              activeBackground: surface?.background?.action?.primary?.focused ?? theme?.background?.action?.primary?.focused,
              activeText: surface?.text?.action?.primary?.focused ?? theme?.text?.action?.primary?.focused,
              activeGutter: surface?.text?.formfield?.focused ?? theme?.text?.formfield?.focused,
              footerBackground: surface?.background?.raised?.high ?? theme?.background?.raised?.high,
            },
            onReset: () => resetPin(decision, sessionID),
            onToast: (message, variant) => toastOf(message, variant ?? "info"),
          })
          if (!picked || !models.some((m: any) => m.id === picked)) return
          await applyPick(decision, sessionID, picked)
          return
        }
        // Favorites snapshot at open: like the built-in /models picker,
        // starring does not reorder the list until the dialog is reopened.
        const favoritesAtOpen = [...(favoritesStore[0]?.favorites ?? [])]
        const favorite = new Set(favoritesAtOpen)
        const liveFavorites = new Set(favoritesAtOpen)
        const favoriteOptions = favoritesFirst(models, favoritesAtOpen)
        const titleOf = new Map<string, string>(
          models.map((m: any) => [m.id, typeof m.name === "string" && m.name.trim() !== "" ? m.name.trim() : m.id]),
        )
        // The native picker paints its favorite marker in the primary color.
        // dialog.select spreads option fields into the host's dialog, so the
        // footer and its runtime-only color reach the row. A host without the
        // theme token still shows the marker in the default secondary color.
        const primary = (context as any).theme?.text?.action?.primary?.focused
        // The dialog groups by category, but search results are flat: keep the
        // provider beside each name there (and in Favorites) as muted text.
        const providerOf = new Map<string, string>(
          models.map((m: any) => [m.id, typeof m.group === "string" ? m.group : ""]),
        )
        const faultOf = new Map<string, string>(
          models.filter((m: any) => typeof m.fault === "string" && m.fault !== "").map((m: any) => [m.id, m.fault]),
        )
        const actions = [
          {
            bind: "ctrl+f",
            title: "Favorite",
            selection: "required" as const,
            onTrigger: async (id: unknown) => {
              if (typeof id !== "string" || id === "") return
              const adding = !liveFavorites.has(id)
              try {
                await favoritesStore[1]?.((draft: DecisionFavoritesStore) => {
                  draft.favorites = toggleFavoriteRef(draft.favorites ?? [], id)
                })
              } catch {
                toastOf("could not save the favorite", "error", 5_000)
                return
              }
              if (adding) liveFavorites.add(id)
              else liveFavorites.delete(id)
              toastOf(
                `${adding ? "Starred" : "Unstarred"} ${titleOf.get(id) ?? id} - reopen /decision-models to see the change`,
                "success",
                5_000,
              )
            },
          },
          ...(pick
            ? [
                {
                  bind: "ctrl+r",
                  title: "Reset",
                  side: "right" as const,
                  selection: "none" as const,
                  onTrigger: async () => {
                    await resetPin(decision, sessionID)
                    dialog.clear?.()
                  },
                },
              ]
            : []),
        ]
        const picked = await dialog.select({
          title: "Decision model for this session",
          placeholder: "filter models (enter picks, ctrl+f favorites, ctrl+r resets)...",
          current: pick || baseRef,
          // Own matching, ordered like the live dialog's fuzzy search (the
          // default search would re-rank and bury hits).
          search: (query: string, options: readonly any[]) => {
            const needle = query.trim()
            if (!needle) return options
            const byID = new Map(options.map((option: any) => [String(option.value), option]))
            return pickerSearchHits(models, needle)
              .map((model) => byID.get(model.id))
              .filter(Boolean)
              .map((option: any) => {
                const id = String(option.value)
                const provider = providerOf.get(id) ?? ""
                const fault = faultOf.get(id)
                return {
                  ...option,
                  category: undefined,
                  description: [provider, fault ? `no: ${fault}` : ""].filter(Boolean).join(" · ") || undefined,
                }
              })
          },
          options: favoriteOptions.map((m: any) => {
            const provider = providerOf.get(m.id) ?? ""
            const title = typeof m.name === "string" && m.name.trim() !== "" ? m.name.trim() : m.id
            const starred = favorite.has(m.id)
            const fault = faultOf.get(m.id)
            const detail = starred
              ? [provider, fault ? `no: ${fault}` : ""].filter(Boolean).join(" · ")
              : fault
                ? `no: ${fault}`
                : ""
            return {
              title,
              value: m.id,
              ...(starred
                ? {
                    category: "Favorites",
                    footer: "*",
                    ...(primary === undefined ? {} : { footerColor: primary }),
                  }
                : provider
                  ? { category: provider }
                  : {}),
              ...(detail ? { description: detail } : {}),
            }
          }),
          actions,
        })
        if (!picked) return
        if (!models.some((m: any) => m.id === picked)) return
        await applyPick(decision, sessionID, picked)
      } catch (err) {
        toastOf(`[decision-models] ${String((err as Error)?.message ?? err)}`, "error", 15_000)
      } finally {
        pickerBusy = false
      }
    }

    return async () => {
      for (const cleanup of cleanups) {
        // hosts have logged "cleanup is not a function" when a registration
        // API returned nothing - never let one missing unregister break the
        // others
        if (typeof cleanup === "function") await cleanup()
      }
    }
  },
}
