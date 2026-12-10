/** @jsxImportSource @opentui/solid */
// The /jev-models dialog: a custom OpenTUI dialog instead of the host's
// static dialog.select, because favorites, search and the ctrl+f label must
// change while the dialog is open. Solid signals drive every row; the host
// dialog only supplies focus, chrome and close handling.
//
// Layout follows the built-in /models picker: bold group headers separated by
// one blank row, full-width model rows with a one-column gutter (the selected
// bar in the dialog surface's formfield focus color), a leading current-model
// marker, a favorite asterisk on the right in the formfield color, and the
// provider name inline after the model name while filtering or in Favorites
// and Recent.
// Keyboard handling rides a modal keymap layer, the same surface the host's
// own picker uses: up/ctrl+p and down/ctrl+n move (wrapping like the built-in),
// pageup/pagedown jump ten, home/end jump to the ends, enter picks and escape
// closes, ctrl+f toggles the highlighted favorite, ctrl+r clears the pin and
// ctrl+a opens the host's connect-integration list. A focused input owns the
// filter text.
import { createEffect, createSignal } from "solid-js"
import { TextAttributes } from "@opentui/core"
import {
  pickerFavoriteLabel,
  pickerRows,
  pickerStep,
  type PickerModelRef,
} from "./logic"

export interface ModelsDialogTokens {
  readonly muted?: any
  readonly selected?: any
  readonly text?: any
  readonly activeBackground?: any
  readonly activeText?: any
  readonly activeGutter?: any
  readonly footerBackground?: any
}

export interface ModelsDialogProps {
  readonly models: readonly PickerModelRef[]
  readonly favoritesStore: readonly [any, any]
  readonly recentStore: readonly [any, any]
  readonly current: string
  readonly canReset: boolean
  readonly tokens: ModelsDialogTokens
  readonly onReset: () => void | Promise<void>
  readonly onToast: (message: string, variant?: "info" | "success" | "warning" | "error") => void
}

/** Shows the live dialog and resolves with the picked ref, or undefined on
 * escape/close. The render callback is called in the dialog's reactive root,
 * so the component's keyboard layer dies with the dialog. */
export function showModelsDialog(context: any, props: ModelsDialogProps): Promise<string | undefined> {
  const dialog = context?.ui?.dialog
  let settle!: (value: string | undefined) => void
  const done = new Promise<string | undefined>((resolve) => {
    settle = resolve
  })
  // dialog.clear() synchronously calls the onClose we pass to dialog.show,
  // i.e. `close` below. onClose must only settle: clearing from it recurses
  // into the host and never resolves (which broke enter and escape).
  let result: string | undefined
  const close = (): void => {
    settle(result)
  }
  const finish = (value: string | undefined): void => {
    result = value
    dialog?.clear?.()
    settle(value)
  }

  function Dialog() {
    const [query, setQuery] = createSignal("")
    const [active, setActive] = createSignal<string | undefined>(
      props.current || props.models[0]?.id || undefined,
    )
    const favorites = (): readonly string[] => props.favoritesStore[0]?.favorites ?? []
    const recent = (): readonly string[] => props.recentStore[0]?.ids ?? []
    const rows = () => pickerRows(props.models, favorites(), recent(), props.current, query())
    const searching = () => query().trim() !== ""
    // The built-in list centers the current row when it opens and on keyboard
    // moves, and keeps rows merely visible on mouse moves.
    let centerScroll = true
    const centerNextScroll = (): void => {
      centerScroll = true
    }
    const move = (delta: number): void => {
      centerNextScroll()
      setActive(pickerStep(rows(), active(), delta))
    }
    const jump = (edge: "first" | "last"): void => {
      const ids = rows().flatMap((row) => (row.kind === "model" ? [row.id] : []))
      if (ids.length === 0) return
      centerNextScroll()
      setActive(edge === "first" ? ids[0] : ids[ids.length - 1])
    }

    let scroll: any
    // The row's position in the list, headers and separators included, is the
    // built-in list's `tops[selected]`. A renderable's `y` is not that position
    // once the box is clipped, so use the row index. The current scroll offset
    // is `scrollTop`, not the box's own `y`.
    const followActive = (): void => {
      if (!scroll) return
      const currentRows = rows()
      const id = active()
      const index = currentRows.findIndex((row) => row.kind === "model" && row.id === id)
      if (index < 0) {
        centerScroll = false
        return
      }
      // Before the first layout the box has no height; the built-in defers a
      // scroll to the next layout for the same reason.
      const height = scroll.height
      if (!height) {
        scroll.afterLayout?.(() => followActive())
        return
      }
      const offset = index - (scroll.scrollTop ?? 0)
      if (centerScroll) {
        centerScroll = false
        scroll.scrollBy(offset - Math.floor(height / 2))
        return
      }
      if (offset >= height) scroll.scrollBy(offset - height + 1)
      if (offset < 0) {
        scroll.scrollBy(offset)
        const first = currentRows[0]
        if (first?.kind === "model" && first.id === id) scroll.scrollTo(0)
      }
    }
    createEffect(() => {
      // rows() and active() are read by followActive, so reorders (a ctrl+f
      // toggle moves a model between sections) also scroll it into view.
      followActive()
      // Filtering can change the list's max height; like the built-in's
      // scroll-after-layout, re-check once the new height is applied.
      scroll?.afterLayout?.(() => followActive())
    })

    const toggleFavorite = (): void => {
      const id = active()
      if (!id || !rows().some((row) => row.kind === "model" && row.id === id)) return
      const adding = !favorites().includes(id)
      try {
        void Promise.resolve(
          props.favoritesStore[1]?.((draft: { favorites?: string[] }) => {
            const rest = (draft.favorites ?? []).filter((value) => value !== id)
            draft.favorites = adding ? [id, ...rest] : rest
          }),
        ).catch(() => props.onToast("could not save the favorite", "error"))
      } catch {
        props.onToast("could not save the favorite", "error")
        return
      }
      // No toast: the asterisk and the footer label change in this same
      // dialog, which is the visible confirmation the native picker gives.
    }

    const pick = (id: string): void => {
      // Never act on a hidden row: a filter can leave a stale selection.
      if (!id || !rows().some((row) => row.kind === "model" && row.id === id)) return
      finish(id)
    }
    const pickActive = (): void => pick(active() ?? "")
    const reset = (): void => {
      if (!props.canReset) return
      void props.onReset()
      finish(undefined)
    }

    // The host dialog pushes a "modal" mode and owns escape itself. A
    // higher-priority modal layer lets this dialog handle the keys while it
    // is open, then disappears with the component. Printable keys still go
    // to the focused filter input below.
    context?.keymap?.layer?.(() => ({
      mode: "modal",
      priority: 10,
      commands: [
        { id: "jev.models.up", title: "Previous model", bind: "up", run: () => move(-1) },
        { id: "jev.models.up-ctrl", title: "Previous model", bind: "ctrl+p", run: () => move(-1) },
        { id: "jev.models.down", title: "Next model", bind: "down", run: () => move(1) },
        { id: "jev.models.down-ctrl", title: "Next model", bind: "ctrl+n", run: () => move(1) },
        { id: "jev.models.page-up", title: "Previous page", bind: "pageup", run: () => move(-10) },
        { id: "jev.models.page-down", title: "Next page", bind: "pagedown", run: () => move(10) },
        { id: "jev.models.home", title: "First model", bind: "home", run: () => jump("first") },
        { id: "jev.models.end", title: "Last model", bind: "end", run: () => jump("last") },
        { id: "jev.models.pick", title: "Pick model", bind: "return", run: pickActive },
        // The built-in picker closes on escape even while its filter is set.
        { id: "jev.models.close", title: "Close dialog", bind: "escape", run: () => finish(undefined) },
        { id: "jev.models.favorite", title: "Toggle favorite", bind: "ctrl+f", run: toggleFavorite },
        { id: "jev.models.reset", title: "Reset pin", bind: "ctrl+r", enabled: () => props.canReset, run: reset },
        {
          id: "jev.models.connect",
          title: "Connect integration",
          bind: "ctrl+a",
          run: () => context?.keymap?.dispatch?.("provider.connect"),
        },
      ],
    }))

    // Footer labels come from the host's shortcut registry, like the built-in
    // picker's footer, so a user-rebound key shows instead of the default.
    const keyLabel = (id: string, fallback: string): string => {
      try {
        return context?.keymap?.shortcuts?.(id)?.[0] ?? fallback
      } catch {
        return fallback
      }
    }
    const [favHover, setFavHover] = createSignal(false)
    const [connectHover, setConnectHover] = createSignal(false)

    return (
      <box flexDirection="column" width="100%" paddingLeft={3} paddingRight={3} paddingBottom={1}>
        <box flexShrink={0} flexDirection="row" marginBottom={1} paddingLeft={1}>
          <input
            focused
            flexGrow={1}
            value={query()}
            placeholder="Search models"
            onInput={(value: string) => {
              setQuery(value)
              // Like the built-in picker, any non-empty filter starts at its
              // first hit; clearing it returns to the pinned/current model.
              const next = pickerRows(props.models, favorites(), recent(), props.current, value)
              if (value.trim() !== "") {
                const first = next.find((row) => row.kind === "model")
                // With no hits nothing may stay highlighted: enter and ctrl+f
                // would otherwise act on a model the list no longer shows.
                setActive(first?.kind === "model" ? first.id : undefined)
                return
              }
              const restored = next.some((row) => row.kind === "model" && row.id === props.current)
                ? props.current
                : pickerStep(next, undefined, 1)
              setActive(restored)
            }}
            textColor={props.tokens.activeText}
            placeholderColor={props.tokens.muted}
            // The input binds return to its own submit action, so it can
            // consume Enter before the keymap layer sees it.
            onSubmit={() => pickActive()}
          />
          <text
            flexShrink={0}
            fg={props.tokens.muted}
            selectable={false}
            onMouseUp={() => finish(undefined)}
          >
            {" esc"}
          </text>
        </box>
        <scrollbox
          ref={(node: any) => {
            scroll = node
          }}
          flexGrow={1}
          minHeight={0}
          // full-bleed list like the built-in: cancel the dialog's 3-col inset
          marginLeft={-3}
          marginRight={-3}
          scrollbarOptions={{ visible: false }}
          scrollAcceleration={{ tick: () => 3, reset: () => {} }}
          maxHeight={Math.max(1, Math.min(rows().length, Math.floor(((context?.renderer?.height ?? 40) as number) / 2) - 6))}
        >
          {rows().length === 0 ? (
            <box paddingLeft={4}>
              <text fg={props.tokens.muted} selectable={false}>
                {searching() ? "No results found" : "No items available"}
              </text>
            </box>
          ) : (
            rows().map((row) => {
              if (row.kind === "blank") return <text selectable={false}>{""}</text>
              if (row.kind === "header") {
                return (
                  <box paddingLeft={4}>
                    <text fg={props.tokens.muted} selectable={false} attributes={TextAttributes.BOLD}>
                      {row.label}
                    </text>
                  </box>
                )
              }
              const isActive = row.id === active()
              return (
                <box
                  flexDirection="row"
                  width="100%"
                  flexShrink={0}
                  // Full-width rows like the built-in picker: the highlight
                  // spans the dialog, a one-column gutter is always reserved
                  // for the selected indicator.
                  // Mouse support like the built-in picker: hovering moves the
                  // highlight, a click moves it and picks.
                  onMouseDown={() => setActive(row.id)}
                  onMouseMove={() => {
                    if (row.id !== active()) setActive(row.id)
                  }}
                  onMouseUp={() => pick(row.id)}
                >
                  <text
                    flexShrink={0}
                    width={1}
                    selectable={false}
                    fg={isActive ? props.tokens.activeGutter ?? props.tokens.activeBackground : undefined}
                  >
                    {isActive ? "┃" : " "}
                  </text>
                  <box
                    flexGrow={1}
                    flexDirection="row"
                    gap={1}
                    paddingLeft={row.current ? 1 : 3}
                    paddingRight={3}
                    backgroundColor={isActive ? props.tokens.activeBackground : undefined}
                  >
                    {row.current && (
                      <text flexShrink={0} fg={props.tokens.selected} selectable={false}>
                        {"▪"}
                      </text>
                    )}
                    <text
                      selectable={false}
                      flexGrow={1}
                      wrapMode="none"
                      truncate
                      fg={isActive ? props.tokens.activeText : props.tokens.text}
                    >
                      <span>{row.title}</span>
                      <span style={{ fg: props.tokens.muted }}>
                        {row.showProvider && row.group ? ` ${row.group}` : ""}
                      </span>
                      <span style={{ fg: props.tokens.muted }}>{row.fault ? ` · no: ${row.fault}` : ""}</span>
                    </text>
                    <text flexShrink={0} fg={props.tokens.selected} selectable={false}>
                      {row.starred ? "*" : ""}
                    </text>
                  </box>
                </box>
              )
            })
          )}
        </scrollbox>
        <box
          flexShrink={0}
          flexDirection="row"
          justifyContent="space-between"
          marginTop={1}
          marginLeft={-3}
          marginRight={-3}
          // The raised band sits flush with the dialog's bottom: cancel the
          // outer box's one-row bottom padding instead of leaving a gap.
          marginBottom={-1}
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
          paddingBottom={1}
          backgroundColor={props.tokens.footerBackground}
        >
          <box flexDirection="row" flexShrink={0}>
            <box
              flexShrink={0}
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={connectHover() ? props.tokens.activeBackground : undefined}
              onMouseOver={() => setConnectHover(true)}
              onMouseOut={() => setConnectHover(false)}
              onMouseUp={() => context?.keymap?.dispatch?.("provider.connect")}
            >
              <text selectable={false}>
                <span>{"connect integration"}</span>
                <span style={{ fg: props.tokens.muted }}>
                  {` ${keyLabel("jev.models.connect", "ctrl+a")}`}
                </span>
              </text>
            </box>
          </box>
          <box flexDirection="row" flexShrink={0}>
            <box
              flexShrink={0}
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={favHover() ? props.tokens.activeBackground : undefined}
              onMouseOver={() => setFavHover(true)}
              onMouseOut={() => setFavHover(false)}
              onMouseUp={toggleFavorite}
            >
              <text selectable={false}>
                <span>{pickerFavoriteLabel(active(), favorites())}</span>
                <span style={{ fg: props.tokens.muted }}>
                  {` ${keyLabel("jev.models.favorite", "ctrl+f")}`}
                </span>
              </text>
            </box>
          </box>
        </box>
      </box>
    )
  }

  // show() resets the dialog to its medium, non-centered presentation, which
  // is the same size the static select used.
  dialog?.show?.(() => <Dialog />, close)
  return done
}
