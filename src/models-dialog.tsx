/** @jsxImportSource @opentui/solid */
// The /jev-models dialog: a custom OpenTUI dialog instead of the host's
// static dialog.select, because favorites, search and the ctrl+f label must
// change while the dialog is open. Solid signals drive every row; the host
// dialog only supplies focus, chrome and close handling.
//
// Layout follows the built-in /models picker: bold group headers separated
// by one blank row, a favorite asterisk on the right in the formfield color,
// a current-model marker in the left gutter, and the provider name inline
// after the model name while filtering (where group headers disappear).
// Keyboard handling is local: up/down (or ctrl+p/n) move, enter picks, escape
// clears the filter before closing, ctrl+f toggles the highlighted favorite,
// ctrl+r clears the pin. A focused input owns the filter text.
import { createSignal } from "solid-js"
import { useKeyboard } from "@opentui/solid"
import {
  pickerFavoriteLabel,
  pickerRows,
  pickerStep,
  type PickerModelRef,
} from "./logic"

export interface ModelsDialogTokens {
  readonly muted?: any
  readonly selected?: any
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
    const move = (delta: number): void => {
      setActive(pickerStep(rows(), active(), delta))
    }

    const toggleFavorite = (): void => {
      const id = active()
      if (!id) return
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

    useKeyboard((event) => {
      if (event.eventType === "release") return
      const key = event.name
      if (key === "up" || (event.ctrl && key === "p")) {
        event.preventDefault()
        move(-1)
      } else if (key === "down" || (event.ctrl && key === "n")) {
        event.preventDefault()
        move(1)
      } else if (key === "return" || key === "enter") {
        event.preventDefault()
        const id = active()
        if (!id) return
        dialog?.clear?.()
        settle(id)
      } else if (key === "escape") {
        event.preventDefault()
        if (searching()) setQuery("")
        else close()
      } else if (event.ctrl && key === "f") {
        event.preventDefault()
        toggleFavorite()
      } else if (event.ctrl && key === "r") {
        event.preventDefault()
        if (!props.canReset) return
        props.onReset()
        dialog?.clear?.()
        settle(undefined)
      }
      // Printable keys belong to the focused filter input below; handling
      // them here as well would type each character twice.
    })

    return (
      <box flexDirection="column" width="100%" height="100%" paddingLeft={1} paddingRight={1}>
        <box flexShrink={0} flexDirection="row" marginBottom={1}>
          <text selectable={false}>{"System One model for this session"}</text>
        </box>
        <box flexShrink={0} marginBottom={1}>
          <input
            focused
            value={query()}
            placeholder="type to filter models..."
            onInput={(value: string) => {
              setQuery(value)
              // Keep the highlight on a visible hit when filtering removes it.
              const next = pickerRows(props.models, favorites(), recent(), props.current, value)
              if (!next.some((row) => row.kind === "model" && row.id === active())) {
                setActive(pickerStep(next, undefined, 1))
              }
            }}
            textColor={props.tokens.activeText}
            placeholderColor={props.tokens.muted}
          />
        </box>
        <scrollbox flexGrow={1} minHeight={0}>
          {rows().map((row) => {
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
              <box flexDirection="row" flexShrink={0} backgroundColor={isActive ? props.tokens.activeBackground : undefined}>
                <text
                  selectable={false}
                  wrapMode="none"
                  truncate
                  fg={isActive ? props.tokens.activeText : props.tokens.muted}
                >
                  <span>{isActive ? "┃ " : "  "}</span>
                  <span style={{ fg: row.current ? props.tokens.selected : undefined }}>
                    {row.current ? "▪ " : "  "}
                  </span>
                  <span>{row.title}</span>
                  <span style={{ fg: props.tokens.muted }}>
                    {searching() && row.group ? ` ${row.group}` : ""}
                  </span>
                  <span style={{ fg: props.tokens.selected }}>{row.starred ? " *" : ""}</span>
                  <span>{row.fault ? ` · no: ${row.fault}` : ""}</span>
                </text>
              </box>
            )
          })}
        </scrollbox>
        <box flexShrink={0} flexDirection="row" justifyContent="space-between" marginTop={1}>
          <text fg={props.tokens.muted} selectable={false}>
            {`ctrl+f ${pickerFavoriteLabel(active(), favorites())} · enter pick · ↑↓ move`}
          </text>
          <text fg={props.tokens.muted} selectable={false}>
            {"esc close"}
          </text>
        </box>
      </box>
    )
  }

  dialog?.show?.(() => <Dialog />, close)
  dialog?.set?.({ size: "large", centered: true })
  return done
}
