import { describe, expect, mock, test } from "bun:test"
import { decisionModelTag } from "../src/logic"
import {
  DECISION_FAVORITES_STORE_KEY,
  DECISION_MODEL_STORE_KEY,
  DECISION_RECENT_STORE_KEY,
  type DecisionFavoritesStore,
  type DecisionModelStore,
  type DecisionRecentStore,
} from "../src/rpc"

// The TUI plugin setup dynamically imports the solid-JSX modules; stub them
// so tests never touch a JSX transform. footer-decision-model doubles as the
// picker's current-session source (sessionHolder).
const sessionHolder = { current: undefined as string | undefined }
// The live dialog is a JSX component; tests drive its controller instead of
// rendering it. The pure row/label rules get their own unit tests.
const customDialog = {
  props: undefined as any,
  pick: undefined as string | undefined,
  reset: false,
}
mock.module("../src/models-dialog.tsx", () => ({
  showModelsDialog: async (_context: any, props: any) => {
    customDialog.props = props
    if (customDialog.reset) {
      customDialog.reset = false
      await props.onReset()
      return undefined
    }
    return customDialog.pick
  },
}))
const noopModule = { default: { id: "stub", setup: async () => async () => {} } }
mock.module("../src/audit-panel.tsx", () => noopModule)
mock.module("../src/footer-marker.tsx", () => noopModule)
mock.module("../src/sidebar.tsx", () => noopModule)
mock.module("../src/status-panel.tsx", () => ({
  default: { id: "stub.status", setup: async () => async () => {} },
  statusRefresh: { current: undefined },
}))
mock.module("../src/footer-decision-model.tsx", () => ({
  default: { id: "stub.model", setup: async () => async () => {} },
  sessionHolder,
}))

interface ToastRow {
  title?: string
  message: string
  variant?: string
  duration?: number
}

function flush(ms = 1): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// "off" (rpc:false) means "host without the rpc surface"; any other value
// (an object parameter bag) means "rpc present".
function makeContext(overrides: { rpc?: boolean | object; dialog?: boolean; customDialog?: boolean }) {
  const toasts: ToastRow[] = []
  const stores = new Map<string, { value: DecisionModelStore; writes: number }>()
  const selectCalls: any[] = []
  const dialogClears: number[] = []
  const rpcDefinitions: unknown[] = []
  const calls: { describe: any[]; set: any[]; reset: any[] } = { describe: [], set: [], reset: [] }

  let pickValue: string | undefined
  let describeValue: any = { base: "jev-1.13-free", models: [{ id: "jev-1.13-free" }, { id: "jev-1.13" }] }
  let setResult: any = { ok: true }
  let resetResult: any = { ok: true }
  let routerSessionID: string | undefined = "s1"
  const context: any = {
    keymap: {
      layer: (build: () => any) => {
        const config = build()
        context.__commands.push(...config.commands)
        return async () => {}
      },
    },
    data: { on: () => () => {} },
    ui: {
      toast: { show: (row: ToastRow) => toasts.push(row) },
      router: {
        current: () => (routerSessionID === undefined ? {} : { data: { sessionID: routerSessionID } }),
      },
      ...(overrides.dialog
        ? {
            dialog: {
              select: async (options: any) => {
                selectCalls.push(options)
                return pickValue
              },
              clear: () => dialogClears.push(1),
              ...(overrides.customDialog
                ? {
                    show: (render: any, onClose: any) => {
                      void render
                      void onClose
                    },
                    set: () => {},
                  }
                : {}),
            },
          }
        : {}),
    },
    storage: {
      store: (_key: string, options: { initial: DecisionModelStore }) => {
        let entry = stores.get(_key)
        if (!entry) {
          entry = { value: options.initial, writes: 0 }
          stores.set(_key, entry)
        }
        return [
          entry.value,
          (updater: (draft: DecisionModelStore) => void) => {
            entry!.writes++
            updater(entry!.value)
          },
        ] as const
      },
      memory: (_key: string, options: { initial: unknown }) => [
        options.initial,
        (mutation: (draft: unknown) => void) => mutation(options.initial),
      ],
    },
    __commands: [] as any[],
  }
  if (overrides.rpc !== false) {
    context.client = {
      rpc: (definition: unknown) => {
        rpcDefinitions.push(definition)
        return {
          describe: async (input: any) => {
            calls.describe.push(input)
            return describeValue
          },
          set: async (input: any) => {
            calls.set.push(input)
            return setResult
          },
          reset: async (input: any) => {
            calls.reset.push(input)
            return resetResult
          },
        }
      },
    }
  }
  return {
    context,
    toasts,
    stores,
    selectCalls,
    dialogClears,
    calls,
    rpcDefinitions,
    setDescribe: (value: any) => (describeValue = value),
    setSetResult: (value: any) => (setResult = value),
    setPickValue: (value: string | undefined) => (pickValue = value),
    setRouterSession: (value: string | undefined) => (routerSessionID = value),
  }
}

async function setupCommand(overrides: Parameters<typeof makeContext>[0]) {
  const parts = makeContext(overrides)
  const tui = (await import("../src/tui.ts")).default
  parts.context.cleanup = await tui.setup(parts.context)
  const command = parts.context.__commands.find((c: any) => c.id === "decision.model")
  expect(command).toBeDefined()
  return { ...parts, command }
}

describe("/decision-models picker", () => {
  test("without the rpc client it toasts the remedy", async () => {
    const harness = await setupCommand({ rpc: false, dialog: true })
    harness.command.run("")
    await flush()
    const last = harness.toasts.at(-1)!
    expect(last.variant).toBe("warning")
    expect(last.message).toContain("rpc unavailable")
    await harness.context.cleanup()
  })

  test("without a session it toasts the guard", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = undefined
    harness.setRouterSession(undefined)
    harness.command.run("")
    await flush()
    expect(harness.toasts.at(-1)!.variant).toBe("warning")
    expect(harness.toasts.at(-1)!.message).toContain("no active session")
    await harness.context.cleanup()
  })

  test("the command takes no arguments so enter opens the dialog directly", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    expect(harness.command.slash).toEqual({ name: "decision-models" })
    await harness.context.cleanup()
  })

  test("direct text pick pins the model, toasts success and writes the label", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.command.run(" jev-1.13 ")
    await flush()
    expect(harness.calls.set).toEqual([{ sessionID: "s1", model: "jev-1.13" }])
    expect(harness.calls.reset.length).toBe(0)
    expect(harness.toasts.at(-1)!.variant).toBe("success")
    expect(harness.toasts.at(-1)!.message).toBe(`Decision model for this session: ${decisionModelTag("jev-1.13")}`)
    const label = harness.stores.get(DECISION_MODEL_STORE_KEY)!
    expect(label.value.sessions?.["s1"]).toBe("jev-1.13")
    await harness.context.cleanup()
  })

  test("rejected pick keeps the label and reports the server's message", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.setSetResult({ ok: false, message: "404 unknown model" })
    harness.command.run("decision-x")
    await flush()
    expect(harness.calls.set).toEqual([{ sessionID: "s1", model: "decision-x" }])
    expect(harness.toasts.at(-1)!.variant).toBe("error")
    expect(harness.toasts.at(-1)!.message).toContain("404 unknown model")
    const label = harness.stores.get(DECISION_MODEL_STORE_KEY)!
    expect(label.value.sessions?.["s1"]).toBeUndefined()
    await harness.context.cleanup()
  })

  test("'reset' argument clears the pin via the server and the label store", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.command.run("reset")
    await flush()
    expect(harness.calls.reset).toEqual([{ sessionID: "s1" }])
    expect(harness.stores.get(DECISION_MODEL_STORE_KEY)!.value.sessions?.["s1"]).toBe("")
    await harness.context.cleanup()
  })

  test("dialog flow lists describe rows, current pick and the reset action", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.setDescribe({
      base: "jev-1.13-free",
      pick: "opencode/jev-1.13",
      models: [
        { id: "opencode/jev-1.13-free", name: "Decision 1.13 Free", group: "OpenCode" },
        { id: "opencode/jev-1.13", name: "Decision 1.13", group: "OpenCode" },
        { id: "opencode-go/decision-broken", name: "Go Decision", group: "OpenCode Go", fault: "401 unauthorized" },
      ],
    })
    harness.command.run("")
    await flush(2)
    expect(harness.calls.describe).toEqual([{ sessionID: "s1" }])
    const dialogInput = harness.selectCalls.at(-1)!
    expect(dialogInput.options).toEqual([
      { title: "Decision 1.13 Free", value: "opencode/jev-1.13-free", category: "OpenCode" },
      { title: "Decision 1.13", value: "opencode/jev-1.13", category: "OpenCode" },
      {
        title: "Go Decision",
        value: "opencode-go/decision-broken",
        category: "OpenCode Go",
        description: "no: 401 unauthorized",
      },
    ])
    expect(dialogInput.current).toBe("opencode/jev-1.13")
    // Search results are flat: the provider rides beside the display name.
    expect(dialogInput.search("go decision", dialogInput.options)).toEqual([
      {
        title: "Go Decision",
        value: "opencode-go/decision-broken",
        category: undefined,
        description: "OpenCode Go · no: 401 unauthorized",
      },
    ])
    expect(dialogInput.actions.map((a: any) => a.bind)).toEqual(["ctrl+f", "ctrl+r"])
    expect(dialogInput.actions[0].title).toBe("Favorite")

    // ctrl+f stars the selected ref in the favorites store and says so
    await dialogInput.actions[0].onTrigger("opencode/jev-1.13-free")
    expect((harness.stores.get(DECISION_FAVORITES_STORE_KEY)!.value as DecisionFavoritesStore).favorites).toEqual([
      "opencode/jev-1.13-free",
    ])
    expect(harness.toasts.at(-1)!.message).toContain("Starred Decision 1.13 Free")
    await dialogInput.actions[0].onTrigger("opencode/jev-1.13-free")
    expect((harness.stores.get(DECISION_FAVORITES_STORE_KEY)!.value as DecisionFavoritesStore).favorites).toEqual([])
    expect(harness.toasts.at(-1)!.message).toContain("Unstarred Decision 1.13 Free")

    // escaping without a pick changes nothing
    harness.setPickValue(undefined)
    await flush()
    expect(harness.calls.set.length).toBe(0)
    await harness.context.cleanup()
  })

  test("favorited models list first under a Favorites category", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.setDescribe({
      base: "opencode/jev-1.13-free",
      models: [
        { id: "opencode/decision-a", name: "Alpha", group: "OpenCode" },
        { id: "opencode/decision-b", name: "Beta", group: "OpenCode" },
        { id: "opencode-go/decision-c", name: "Gamma", group: "OpenCode Go" },
      ],
    })
    harness.setPickValue(undefined)
    const store = harness.stores.get(DECISION_FAVORITES_STORE_KEY)!
    ;(store.value as DecisionFavoritesStore).favorites = ["opencode-go/decision-c"]
    harness.context.theme = { text: { action: { primary: { focused: "blue" } } } }
    harness.command.run("")
    await flush(2)
    const dialogInput = harness.selectCalls.at(-1)!
    expect(dialogInput.options).toEqual([
      {
        title: "Gamma",
        value: "opencode-go/decision-c",
        category: "Favorites",
        description: "OpenCode Go",
        footer: "*",
        footerColor: "blue",
      },
      { title: "Alpha", value: "opencode/decision-a", category: "OpenCode" },
      { title: "Beta", value: "opencode/decision-b", category: "OpenCode" },
    ])
    // the fallback search orders hits like the live dialog's fuzzy search
    // (relevance, ties keep the option order), and favorites carry the
    // provider as muted text instead of a "(Favorite)" label
    const hits = dialogInput.search("decision", dialogInput.options)
    // relevance order over the deployment's models (ties keep model order),
    // not the favorites-first grouped order
    expect(hits.map((o: any) => o.value)).toEqual([
      "opencode/decision-a",
      "opencode/decision-b",
      "opencode-go/decision-c",
    ])
    expect(hits[0]).toEqual({
      title: "Alpha",
      value: "opencode/decision-a",
      category: undefined,
      description: "OpenCode",
      footer: undefined,
      footerColor: undefined,
    })
    await harness.context.cleanup()
  })

  test("an unpinned bare chain model still marks its prefixed row current", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.setDescribe({
      base: "jev-1.13-free",
      models: [{ id: "opencode/jev-1.13-free", name: "Decision 1.13 Free", group: "OpenCode" }],
    })
    harness.setPickValue(undefined)
    harness.command.run("")
    await flush(2)
    expect(harness.selectCalls.at(-1)!.current).toBe("opencode/jev-1.13-free")
    await harness.context.cleanup()
  })

  test("closing with a pick applies it", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.setPickValue("jev-1.13-free")
    harness.command.run("")
    await flush(2)
    expect(harness.calls.set).toEqual([{ sessionID: "s1", model: "jev-1.13-free" }])
    expect(harness.stores.get(DECISION_MODEL_STORE_KEY)!.value.sessions?.["s1"]).toBe("jev-1.13-free")
    await harness.context.cleanup()
  })

  test("the dialog's ctrl+r action resets pin and label, then clears the dialog", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = "s1"
    harness.setDescribe({ base: "jev-1.13-free", pick: "jev-1.13", models: [{ id: "jev-1.13" }] })
    harness.setPickValue(undefined)
    harness.command.run("")
    await flush(2)
    const action = harness.selectCalls.at(-1)!.actions.at(-1)!
    await action.onTrigger()
    expect(harness.calls.reset).toEqual([{ sessionID: "s1" }])
    expect(harness.dialogClears.length).toBe(1)
    expect(harness.stores.get(DECISION_MODEL_STORE_KEY)!.value.sessions?.["s1"]).toBe("")
    await harness.context.cleanup()
  })

  test("the live dialog applies a pick and records it in Recent", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true, customDialog: true })
    sessionHolder.current = "s1"
    harness.setDescribe({
      base: "decision-b",
      models: [
        { id: "opencode-go/decision-a", name: "A", group: "OpenCode Go" },
        { id: "opencode/decision-b", name: "B", group: "OpenCode" },
      ],
    })
    customDialog.pick = "opencode/decision-b"
    customDialog.reset = false
    harness.command.run("")
    await flush(2)
    expect(customDialog.props.models.length).toBe(2)
    expect(customDialog.props.current).toBe("opencode/decision-b")
    expect(customDialog.props.canReset).toBe(false)
    expect(harness.calls.set).toEqual([{ sessionID: "s1", model: "opencode/decision-b" }])
    const recent = harness.stores.get(DECISION_RECENT_STORE_KEY)!.value as DecisionRecentStore
    expect(recent.ids).toEqual(["opencode/decision-b"])
    customDialog.pick = undefined
    await harness.context.cleanup()
  })

  test("the live dialog's reset clears the pin without a pick", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true, customDialog: true })
    sessionHolder.current = "s1"
    harness.setDescribe({ base: "jev-1.13-free", pick: "jev-1.13", models: [{ id: "jev-1.13", name: "Decision" }] })
    customDialog.reset = true
    harness.command.run("")
    await flush(2)
    expect(customDialog.props.canReset).toBe(true)
    expect(harness.calls.reset).toEqual([{ sessionID: "s1" }])
    expect(harness.calls.set.length).toBe(0)
    expect((harness.stores.get(DECISION_MODEL_STORE_KEY)!.value as DecisionModelStore).sessions?.["s1"]).toBe("")
    await harness.context.cleanup()
  })

  test("no dialog surface toasts the direct-command remedy", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: false })
    sessionHolder.current = "s1"
    harness.command.run("")
    await flush()
    expect(harness.toasts.at(-1)!.variant).toBe("warning")
    expect(harness.toasts.at(-1)!.message).toContain("dialog show or select surface")
    await harness.context.cleanup()
  })

  test("falls back to the router when the footer holder has nothing", async () => {
    const harness = await setupCommand({ rpc: {}, dialog: true })
    sessionHolder.current = undefined
    harness.setRouterSession("s2")
    harness.command.run("jev-1.13")
    await flush()
    expect(harness.calls.set).toEqual([{ sessionID: "s2", model: "jev-1.13" }])
    await harness.context.cleanup()
  })
})
