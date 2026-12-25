/** @jsxImportSource @opentui/solid */
// TUI decision sidebar: one session-scoped summary in the host's sidebar slot
// (`sidebar.content`). Pure renderer with a split ownership: src/tui.ts owns
// every RPC/event subscription and writes the event-fed stores - the pending
// ring, the judged feed, and the usage totals - while this module only reads
// those and renders, and owns the one piece of state it writes itself: the
// section collapse toggle (UI-only). No ./rpc import, no subscription of its
// own (see AGENTS.md: panels must not subscribe themselves). `wiring.onSession`
// is the sanctioned render→scheduler bridge: the slot's render callback reports
// the rendered session, guarded by closure state (`lastSession`) so tui.ts
// refreshes the status snapshot once per session change, not per render.
//
// One host-style section: a single header row at column 0 (▼ expanded /
// ▶ collapsed + bold title "Decisions", the Workflows section's glyphs) that
// toggles on click and folds the entire content; the collapse state is UI-only
// (memory store), default expanded, and the folded section renders its header
// alone. Under the header the health row comes first, then the pinned usage
// block; every bulleted row matches the host sidebar's visual grammar: a
// tone-colored bullet, a bright label, and a right-aligned muted stat on the
// primary line, plus an optional muted detail line indented two columns under
// the label. A subsection with nothing to show renders no rows:
//   1. health/model - "• model" + effective model right; an unchecked chain is
//      a bare warn bullet (never FAULT), a faulted chain an error FAULT detail
//   2. usage (pinned under the health row, no bullet) - at most two muted
//      stat lines: "N judged · med Xms · last Yms" (numbers render bright,
//      labels muted) and, only once calls beyond shell land, the cumulative
//      per-kind counts "shell (n) file (n) other (n)"
//   3. route - "• route" + effort/pin tag right; routed model detail
//   4. approvals - pending prompts only, warn bullet, one line:
//      "• <action>: <elided resource>"
//   5. judged feed - the newest screen verdicts and approval resolutions, one
//      line each ("• shell: echo …"): the tool/action plus the redacted, elided
//      call/resource, the colored bullet carrying the verdict tone; a quiet
//      short-circuit (no answered judgment, ok/info tone) renders muted, while
//      gates, judgment-fail fallbacks, and failed screens keep their tone
//
// Fail-closed: a missing value renders a dash or stays out; nothing is ever
// guessed. Read-only: no approve/refuse affordances. The sidebar's visibility
// is host-owned, so it renders unconditionally and filters by input.sessionID.
import type { JSX } from "@opentui/solid"
import { type AuditTone } from "./audit"
import {
  SIDEBAR_COLLAPSE_STORE_KEY,
  SIDEBAR_FEED_STORE_KEY,
  SIDEBAR_PENDING_STORE_KEY,
  SIDEBAR_USAGE_STORE_KEY,
  elideMiddle,
  sidebarCallLabel,
  sidebarFeedRows,
  sidebarFeedRowTone,
  sidebarHealthView,
  sidebarIsCollapsed,
  sidebarToggleCollapse,
  sidebarUsageEmpty,
  sidebarUsageLines,
  type SidebarCollapseState,
  type SidebarFeedEntry,
  type SidebarFeedStore,
  type SidebarPendingEntry,
  type SidebarPendingStore,
  type SidebarUsage,
  type RouteStoreView,
} from "./logic"
import { STATUS_STORE_KEY, effectiveModel, type StatusStore } from "./status"
import { legacySeededStore } from "./tui-legacy-store"

/** The snapshot type behind StatusStore.status, without importing ./rpc. */
type StatusSnapshot = NonNullable<StatusStore["status"]>

/** One sidebar row in the host's Workflows-style grammar: a tone-colored
 * bullet, a bright label, an optional right-aligned muted stat, and an
 * optional muted detail line indented under the label. */
interface SidebarRow {
  /** Bullet tone; undefined renders the bullet muted. */
  tone?: AuditTone
  label: string
  stat?: string
  detail?: string
}

/** AGENTS.md requires panels stay unselectable (mouse text selection over the
 * panel tree corrupts the TUI). `text` exposes the prop, `box` does not in the
 * host's JSX types, so spread it there. */
const NO_SELECT = { selectable: false }

/** OpenTUI renders accessor children (`{() => <text/>}`) reactively, but its
 * JSX types only accept `string | Element`. Returning the function unchanged
 * keeps the runtime shape while satisfying the types (same as the audit panel). */
const reactiveChild = (render: () => unknown): any => render

/** Field cap for every interpolated string (model refs, fault diagnostics,
 * route labels, pending/verdict rows): collapse whitespace first (the
 * audit panel's oneLine) so a multiline value cannot break the row, then keep
 * both ends of a long value visible instead of letting the renderer clip the
 * tail. */
const FIELD_CAP = 120
const FIELD_TAIL = 40
const collapse = (value: string): string => value.replace(/\s+/g, " ").trim()
const elideField = (value: string): string => elideMiddle(collapse(value), FIELD_CAP, FIELD_TAIL)

/** Group 1: effective decision model + serving/fault state. One row: bullet +
 * label right, effective model as the right stat, serving/fault detail. An
 * unchecked chain (no ping verdict yet - a host-served ref defers its setup
 * ping) is a bare warn bullet — the color carries the state, a detail line
 * would add no information; only a checked-and-failed chain reads as a FAULT. A stale or malformed snapshot (no health object) renders
 * nothing: the section stays out rather than the slot throwing. */
function healthRows(snapshot: StatusSnapshot): SidebarRow[] {
  const view = sidebarHealthView(snapshot, effectiveModel(snapshot))
  if (!view) return []
  const serving = view.serving
  const unchecked = !view.ok && view.primaryChecked === false
  const tone: AuditTone = unchecked
    ? "warn"
    : !view.ok
      ? "error"
      : serving && serving !== view.effective
        ? "warn"
        : "ok"
  const detail = unchecked
    ? undefined
    : !view.ok
      ? `FAULT - ${elideField(view.fault ?? "unknown")}`
      : serving && serving !== view.effective
        ? `serving ${elideField(serving)} (${view.primaryChecked === false ? "unchecked" : "faulted"})`
        : undefined
  return [{ tone, label: "model", stat: elideField(view.effective || "—"), detail }]
}

/** Group 2: this session's route. One row: the effort variant (or pin tag)
 * right, the routed model as the detail. */
function routeRows(route: RouteStoreView | undefined, sessionID: string): SidebarRow[] {
  const routed = route?.sessions?.[sessionID]
  if (!routed?.model) return []
  const stat =
    routed.variant && routed.variant !== "default"
      ? `@${elideField(routed.variant)}`
      : routed.entry
        ? elideField(routed.entry)
        : undefined
  return [{ label: "route", stat, detail: elideField(routed.model) }]
}

/** Group 3: pending prompts. Pending rows are session-scoped; the TUI-owned
 * ring TTL-prunes them on write, so the renderer only filters by session.
 * Every interpolated string is whitespace-collapsed and elided (host action
 * strings are uncapped). Pending rows carry the warn bullet and the same
 * one-line grammar as the feed ("action: resource"), so the feed reads
 * uniformly once they resolve. */
function approvalRows(pending: readonly SidebarPendingEntry[]): SidebarRow[] {
  const rows: SidebarRow[] = []
  for (const item of pending) {
    rows.push({
      tone: "warn",
      label: elideField(sidebarCallLabel(item.action ?? "", item.resource)),
    })
  }
  return rows
}

/** Group 4: the judged feed - the newest screen verdicts and approval
 * resolutions for this session (newest first, capped). One line per row: the
 * tool/action plus the redacted, elided call/resource ("shell: echo …"); the
 * colored bullet is the verdict (the row's audit tone), so no verdict text
 * and no detail line ride the row. */
function feedRows(entries: readonly SidebarFeedEntry[]): SidebarRow[] {
  return entries.map((entry) => ({
    // Mute only quiet short-circuits (sidebarFeedRowTone): judged rows and
    // warn/error short-circuits keep their verdict color.
    tone: sidebarFeedRowTone(entry),
    label: elideField(sidebarCallLabel(entry.action, entry.subject)),
  }))
}

interface SidebarProps {
  sessionID: string
  context: any
  status: readonly [StatusStore, unknown]
  route: readonly [RouteStoreView, unknown] | undefined
  pending: readonly [SidebarPendingStore, unknown]
  feed: readonly [SidebarFeedStore, unknown]
  usage: readonly [SidebarUsage, unknown]
  /** UI-only collapse state (memory store) for the single section header.
   * The setter is typed (not `unknown`) because this module writes it. */
  collapse: readonly [SidebarCollapseState, (mutation: (draft: SidebarCollapseState) => void) => void]
}

/** Status-derived groups read a durable store that can survive a plugin
 * hot reload under an older shape: a builder that throws must omit its rows,
 * never crash the slot (same contract as status-panel.tsx). Generic over the
 * row shape and the pinned block's strings. */
const guardSection = <T,>(build: () => T[]): T[] => {
  try {
    return build()
  } catch {
    return []
  }
}

function Sidebar(props: SidebarProps): JSX.Element {
  const muted = (): string | undefined => props.context?.theme?.text?.muted
  const base = (): string | undefined => props.context?.theme?.text?.base
  // Bullet palette matching the host sidebar's visual grammar: the host
  // theme's feedback colors, falling back to base/muted when a theme lacks
  // them; an untinted bullet renders muted.
  const toneColor = (tone: AuditTone | undefined): string | undefined => {
    const t = props.context?.theme?.text
    switch (tone) {
      case "ok":
        return t?.feedback?.success?.base ?? t?.base
      case "warn":
        return t?.feedback?.warning?.base ?? t?.muted
      case "error":
        return t?.feedback?.error?.base ?? t?.base
      case "info":
        return t?.feedback?.info?.base ?? t?.base
      default:
        return t?.muted
    }
  }

  const toggle = (): void => {
    props.collapse[1]((draft) => {
      draft.collapsed = sidebarToggleCollapse(draft).collapsed
    })
  }

  // The body: flat rows in the host's row grammar, one group per subsection.
  // A subsection with nothing to show contributes no rows; a folded section
  // skips the body entirely and renders its header alone.
  const body = (): SidebarRow[] => {
    const sessionID = props.sessionID
    // The TUI-owned ring TTL-prunes on write (createPendingRing); the
    // renderer only filters by session.
    const pending = (props.pending[0]?.entries ?? []).filter((item) => item.sessionID === sessionID)
    const groups: Array<() => SidebarRow[]> = [
      () => routeRows(props.route?.[0], sessionID),
      () => guardSection(() => approvalRows(pending)),
      () => guardSection(() => feedRows(sidebarFeedRows(props.feed[0]?.entries ?? [], sessionID))),
    ]
    const rows: SidebarRow[] = []
    for (const build of groups) rows.push(...build())
    return rows
  }

  // The two renderers: a bulleted row in the host's grammar (health and body
  // rows share it), and a bullet-less centered usage line (a stats block,
  // not a row).
  const rowBox = (row: SidebarRow): JSX.Element => (
    <box flexDirection="column" {...NO_SELECT}>
      <box flexDirection="row" gap={1} minWidth={0} {...NO_SELECT}>
        <text selectable={false} fg={toneColor(row.tone)} wrapMode="none" flexShrink={0}>
          {"•"}
        </text>
        <text
          selectable={false}
          fg={base()}
          wrapMode="none"
          truncate
          flexGrow={1}
          flexShrink={1}
          minWidth={0}
        >
          {row.label}
        </text>
        {row.stat ? (
          <text selectable={false} fg={muted()} wrapMode="none" flexShrink={0}>
            {row.stat}
          </text>
        ) : null}
      </box>
      {row.detail ? (
        <text selectable={false} fg={muted()} wrapMode="none" truncate paddingLeft={2}>
          {row.detail}
        </text>
      ) : null}
    </box>
  )
  // The pinned usage line: a bullet-less stats block. Numbers (the judged
  // count, the med/last latency values, the per-kind counts) render bright
  // (text.base) with the labels muted, via OpenTUI's inline <span fg> (the
  // same primitive the picker uses). No `truncate`: the compact `med` token
  // keeps the line narrow, and a too-wide line clips at the edge instead of
  // middle-eliding mid-word through its digits.
  const usageBox = (line: string): JSX.Element => (
    <box flexDirection="column" alignItems="center" {...NO_SELECT}>
      <text selectable={false} fg={muted()} wrapMode="none">
        {line
          .split(/(\d[\w.]*)/g)
          .map((part) =>
            /^\d/.test(part) ? (
              <span style={{ fg: base() }}>{part}</span>
            ) : (
              part
            ),
          )}
      </text>
    </box>
  )

  return (
    // No padding: the host's sibling sections (MCP, Workflows, Context,
    // Recap) render their headers at column 0, so this section's rows start
    // at column 0 as well.
    <box flexDirection="column" {...NO_SELECT}>
      {reactiveChild(() => {
        const collapsed = sidebarIsCollapsed(props.collapse[0])
        const header = (
          // The header row carries the fold control (glyph + bold title); the
          // click stops here so the host sidebar container never sees it. The
          // handler shape is RenderableOptions.onMouseDown; runtime click
          // delivery depends on the host enabling mouse tracking and is not
          // exercised by unit tests.
          <box
            flexDirection="row"
            gap={1}
            {...NO_SELECT}
            onMouseDown={(event) => { event.stopPropagation(); toggle() }}
          >
            <text selectable={false} fg={base()} wrapMode="none">
              {collapsed ? "▶" : "▼"}
            </text>
            <text selectable={false} fg={base()} wrapMode="none" truncate>
              <b>Decisions</b>
            </text>
          </box>
        )
        if (collapsed) return header
        // Health first: the deployment-model state is the summary's headline
        // and renders above the pinned usage block. The health fields are a
        // process-wide deployment verdict (per model fingerprint), not
        // session-scoped, so the row renders from the latest snapshot no
        // matter which session it was fetched for - session gating stays only
        // on the genuinely session-scoped fields (the route row). Fail closed:
        // a malformed or missing snapshot renders nothing (healthRows returns
        // no rows rather than the slot throwing).
        const snapshot = props.status[0]?.status ?? null
        const health = guardSection(() => (snapshot ? healthRows(snapshot) : []))
        return [
          header,
          ...health.map(rowBox),
          // The pinned usage block: bullet-less (a stats block, not a row).
          // Two muted lines; nothing renders before the first judgment or
          // counted call.
          ...guardSection(() => sidebarUsageLines(props.usage[0])).map(usageBox),
          ...body().map(rowBox),
        ]
      })}
    </box>
  )
}

interface SidebarWiring {
  /** The route store handle tui.ts owns (the src/rpc.ts route store); the
   * sidebar reads it instead of importing ./rpc. */
  readonly routeStore?: readonly [RouteStoreView, unknown]
  /** Called when the rendered session changes (first render included), so
   * tui.ts can refresh the status snapshot for this session. The callback is
   * tui-owned; this module stays a pure renderer. */
  readonly onSession?: (sessionID: string) => void
}

/** Minimal host surface this setup uses; the full TUI context is host-owned
 * and much larger, so only the touched members are declared. Typing the
 * parameter (instead of `any`) is what lets `storage.memory<T>(...)` carry a
 * type argument - a call on an untyped receiver cannot take one (TS2347). */
interface SidebarContext {
  readonly storage: {
    memory<T>(key: string, options: { initial: T }): [T, (updater: (draft: T) => void) => void]
  }
  readonly ui: {
    readonly slot?: (input: any) => () => void
    /** The host's ui carries more members (toast, panel, dialog); the index
     * signature keeps this minimal surface assignable from the full context
     * without declaring members this module never touches. */
    readonly [member: string]: unknown
  }
}

export default {
  id: "atvari.jev.tui.sidebar",
  setup(context: SidebarContext, wiring: SidebarWiring) {
    const status = legacySeededStore<StatusStore>(context, STATUS_STORE_KEY, "jev-status", {
      status: null,
      at: 0,
    })
    // Memory stores: tui.ts writes them from the `permission`, feed (screen +
    // approval), and `usage` events; nothing persists, a TUI restart starts
    // them empty.
    const pending = context.storage.memory<SidebarPendingStore>(SIDEBAR_PENDING_STORE_KEY, {
      initial: { entries: [] },
    })
    const feed = context.storage.memory<SidebarFeedStore>(SIDEBAR_FEED_STORE_KEY, {
      initial: { entries: [] },
    })
    const usage = context.storage.memory<SidebarUsage>(SIDEBAR_USAGE_STORE_KEY, {
      initial: sidebarUsageEmpty(),
    })
    // UI-only collapse state for the section header: nothing persists, a TUI
    // restart starts the section expanded.
    const collapse = context.storage.memory<SidebarCollapseState>(SIDEBAR_COLLAPSE_STORE_KEY, {
      initial: { collapsed: false },
    })
    // Closure state, not reactive: notify tui.ts once per session change.
    let lastSession = ""
    const unslot = context.ui.slot?.({
      append: "sidebar.content",
      render: (input: { sessionID?: string }): JSX.Element | null => {
        const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
        if (!sessionID) return null
        if (wiring.onSession && sessionID !== lastSession) {
          lastSession = sessionID
          try {
            wiring.onSession(sessionID)
          } catch {}
        }
        return (
          <Sidebar
            sessionID={sessionID}
            context={context}
            status={status}
            route={wiring.routeStore}
            pending={pending}
            feed={feed}
            usage={usage}
            collapse={collapse}
          />
        )
      },
    })
    return async () => {
      // The host may hand back nothing; never let a missing unregister throw.
      if (typeof unslot === "function") unslot()
    }
  },
}