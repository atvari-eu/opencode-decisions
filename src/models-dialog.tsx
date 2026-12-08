/** @jsxImportSource @opentui/solid */
// The /jev-models dialog: a custom OpenTUI dialog instead of the host's
// static dialog.select, because favorites, search and the ctrl+f label must
// change while the dialog is open. Solid signals drive every row; the host
// dialog only supplies focus, chrome and close handling.
//
// Layout follows the built-in /models picker: group headers separated by one
// blank row, model rows aligned with their header, a favorite asterisk on the
// right in the primary action color, a leading current-model marker, and the
// provider name inline after the model name while filtering (where group
// headers disappear).
// Keyboard handling rides a modal keymap layer, the same surface the host's
// own picker uses: up/ctrl+p and down/ctrl+n move (wrapping like the built-in),
// pageup/pagedown jump ten, home/end jump to the ends, enter picks and escape
// closes, ctrl+f toggles the highlighted favorite, ctrl+r clears the pin. A
// focused input owns the filter text.
import { createEffect, createSignal } from "solid-js"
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
  const close = (): void => {
    dialog?.clear?.()
    settle(undefined)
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
    // The built-in list centers the row on keyboard moves and keeps it
    // merely visible on mouse moves.
    let centerScroll = false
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
    const rowRefs = new Map<string, any>()
    createEffect(() => {
      // rows() is read so reorders (a ctrl+f toggle moves the highlighted
      // model between sections) also scroll the active row into view.
      const currentRows = rows()
      const id = active()
      const index = currentRows.findIndex((row) => row.kind === "model" && row.id === id)
      const row = id && index >= 0 ? rowRefs.get(id) : undefined
      if (row && scroll) {
        // Same viewport math as the built-in list: keep the highlighted row
        // visible, using the older scrollBy/scrollTo surface the host uses.
        const offset = row.y - scroll.y
        if (centerScroll) {
          centerScroll = false
          scroll.scrollBy(offset - Math.floor(scroll.height / 2))
          return
        }
        if (offset >= scroll.height) scroll.scrollBy(offset - scroll.height + 1)
        if (offset < 0) {
          scroll.scrollBy(offset)
          const first = rows()[0]
          if (first?.kind === "model" && first.id === active()) scroll.scrollTo(0)
        }
      }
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
      dialog?.clear?.()
      settle(id)
    }
    const pickActive = (): void => pick(active() ?? "")
    const reset = (): void => {
      if (!props.canReset) return
      void props.onReset()
      dialog?.clear?.()
      settle(undefined)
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
        { id: "jev.models.close", title: "Close dialog", bind: "escape", run: close },
        { id: "jev.models.favorite", title: "Toggle favorite", bind: "ctrl+f", run: toggleFavorite },
        { id: "jev.models.reset", title: "Reset pin", bind: "ctrl+r", enabled: () => props.canReset, run: reset },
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
    const [resetHover, setResetHover] = createSignal(false)

    return (
      <box flexDirection="column" width="100%" paddingLeft={1}>
        <box flexShrink={0} flexDirection="row" marginBottom={1}>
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
          />
          <text
            flexShrink={0}
            fg={props.tokens.muted}
            selectable={false}
            onMouseUp={close}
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
          scrollbarOptions={{ visible: false }}
          scrollAcceleration={{ tick: () => 3, reset: () => {} }}
          maxHeight={Math.max(1, Math.min(rows().length, Math.floor(((context?.renderer?.height ?? 40) as number) / 2) - 6))}
        >
          {rows().length === 0 ? (
            <text fg={props.tokens.muted} selectable={false}>
              {searching() ? "No results found" : "No items available"}
            </text>
          ) : (
            rows().map((row) => {
              if (row.kind === "blank") return <text selectable={false}>{""}</text>
              if (row.kind === "header") {
                return (
                  <text fg={props.tokens.muted} selectable={false}>
                    {row.label}
                  </text>
                )
              }
              const isActive = row.id === active()
              return (
                <box
                  ref={(node: any) => {
                    if (node) rowRefs.set(row.id, node)
                    else rowRefs.delete(row.id)
                  }}
                  flexDirection="row"
                  width="100%"
                  flexShrink={0}
                  backgroundColor={isActive ? props.tokens.activeBackground : undefined}
                  // Mouse support like the built-in picker: hovering moves the
                  // highlight, a click moves it and picks.
                  onMouseDown={() => setActive(row.id)}
                  onMouseMove={() => {
                    if (row.id !== active()) setActive(row.id)
                  }}
                  onMouseUp={() => pick(row.id)}
                >
                  <text
                    selectable={false}
                    flexGrow={1}
                    wrapMode="none"
                    truncate
                    fg={isActive ? props.tokens.activeText : props.tokens.text}
                  >
                    <span style={{ fg: row.current ? props.tokens.selected : undefined }}>
                      {row.current ? "▪ " : ""}
                    </span>
                    <span>{row.title}</span>
                    <span style={{ fg: props.tokens.muted }}>
                      {searching() && row.group ? ` ${row.group}` : ""}
                    </span>
                    <span style={{ fg: props.tokens.muted }}>{row.fault ? ` · no: ${row.fault}` : ""}</span>
                  </text>
                  <text flexShrink={0} fg={props.tokens.activeText} selectable={false}>
                    {row.starred ? "*" : ""}
                  </text>
                </box>
              )
            })
          )}
        </scrollbox>
        <box flexShrink={0} flexDirection="row" justifyContent="space-between" marginTop={1}>
          <box flexDirection="row" gap={1} flexShrink={0}>
            <box
              flexShrink={0}
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={favHover() ? props.tokens.activeBackground : undefined}
              onMouseOver={() => setFavHover(true)}
              onMouseOut={() => setFavHover(false)}
              onMouseUp={toggleFavorite}
            >
              <text fg={props.tokens.text} selectable={false}>
                {`${keyLabel("jev.models.favorite", "ctrl+f")} ${pickerFavoriteLabel(active(), favorites())}`}
              </text>
            </box>
            <text fg={props.tokens.muted} selectable={false}>
              {"enter pick · ↑↓ move"}
            </text>
          </box>
          {props.canReset && (
            <box
              flexShrink={0}
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={resetHover() ? props.tokens.activeBackground : undefined}
              onMouseOver={() => setResetHover(true)}
              onMouseOut={() => setResetHover(false)}
              onMouseUp={reset}
            >
              <text fg={props.tokens.text} selectable={false}>
                {`${keyLabel("jev.models.reset", "ctrl+r")} reset`}
              </text>
            </box>
          )}
        </box>
      </box>
    )
  }

  // show() resets the dialog to its medium, non-centered presentation, which
  // is the same size the static select used.
  dialog?.show?.(() => <Dialog />, close)
  return done
}
