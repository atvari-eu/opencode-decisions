// Regression for subagent-completion wakes on a routed session.
//
// A <background-result> wakes its parent with a plain model step: the prompt
// hook that routes off an auto entry never runs, so a parent resting on the
// pseudo-model dispatched to its deliberately closed port (ECONNREFUSED) and
// the turn ended with outcome=failed. The host's experimental.idle hook sees
// the still-running background work just before the session goes idle, so
// while the session's own subagent/shell runs it stays on its last real
// model. The next idle (after the result is handled) re-parks on the entry.

import { afterAll, describe, expect, test } from "bun:test"

const savedEnv = {
  OPENCODE_BIN: process.env.OPENCODE_BIN,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
}
// No JEV_ENDPOINT any more: a fetch stub failing like a refused port keeps
// the deployment offline (discovery fails -> baked Console route; the init
// ping fails -> judged features fault closed, no network).
const OFFLINE_FETCH = globalThis.fetch
globalThis.fetch = (async () => {
  throw new Error("fetch failed: ECONNREFUSED")
}) as unknown as typeof globalThis.fetch
process.env.OPENCODE_BIN = "/bin/false"
process.env.XDG_DATA_HOME = `/tmp/jev-background-${process.pid}`

const SID = "ses_parent"
const AUTO = { providerID: "opencode-decisions", id: "auto", variant: "default" }
const REAL = { providerID: "opencode", id: "cheap" }

function makeHost(resting: boolean) {
  const calls: Array<{ providerID: string; id: string; variant?: string }> = []
  const hooks = new Map<string, (event: any) => Promise<void>>()
  const store = new Map<string, any>([
    [
      `route-pin/${SID}`,
      resting
        ? { to: AUTO, from: REAL, entry: AUTO }
        : { to: REAL, from: AUTO, entry: AUTO },
    ],
    ["route-pool/opencode-decisions/auto", ["opencode/cheap"]],
  ])
  let current: any = resting ? { ...AUTO } : { ...REAL }
  const rows = [{ type: "model-switched", model: { ...REAL }, previous: { ...AUTO } }]

  const noopEditor: any = {
    namespace: () => {},
    add: () => {},
    remove: () => {},
    set: () => {},
    update: () => {},
    list: () => [],
    get: () => undefined,
    default: () => {},
  }
  const ctx: any = {
    options: { screen: { enabled: false }, auto: { candidates: ["opencode/cheap"] } },
    location: { directory: "/tmp/jev-background-wake" },
    app: { version: "0.0.0-test" },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: any) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
    },
    session: {
      hook: async (name: string, fn: any) => {
        hooks.set(name, fn)
        return { dispose: async () => void hooks.delete(name) }
      },
      get: async () => ({ model: current }),
      context: async () => rows,
      switchModel: async (input: any) => {
        calls.push({ ...input.model })
        current = {
          providerID: input.model.providerID,
          id: input.model.id,
          variant: input.model.variant ?? "default",
        }
      },
      synthetic: async () => {},
      prompt: async () => ({}),
      generate: async () => ({ text: "" }),
      command: async () => ({}),
      compact: async () => ({}),
      create: async () => ({}),
    },
    tool: { transform: async (cb: any) => cb(noopEditor), hook: async () => undefined, list: async () => [] },
    command: { transform: async (cb: any) => cb(noopEditor), list: async () => [] },
    model: {
      list: async () => ({ data: [{ providerID: "opencode", id: "cheap", variants: [] }] }),
      get: async () => null,
      transform: async (cb: any) => cb(noopEditor),
    },
    provider: {
      transform: async (cb: any) => cb(noopEditor),
      get: async () => null,
      list: async () => ({ data: [{ id: "opencode", activation: "enabled" }] }),
    },
    event: { subscribe: async function* () {}, hook: async () => undefined, publish: async () => {} },
    permission: { hook: async () => undefined, askDecision: async () => null },
    rpc: { call: async () => null },
  }

  return {
    ctx,
    calls,
    current: () => current,
    fireIdle: async (event: any) => {
      const hook = hooks.get("experimental.idle")
      if (!hook) throw new Error("idle hook was not registered")
      await hook({ sessionID: SID, background: [], ...event })
    },
    cleanup: async () => {
      for (const fn of [...hooks.values()]) await fn({ sessionID: SID, background: [] })
    },
  }
}

const plugin = (await import("../src/index.ts")).default
const setup = async (host: ReturnType<typeof makeHost>) => {
  await plugin.setup(host.ctx)
  return host
}

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  globalThis.fetch = OFFLINE_FETCH
})

describe("background-result wake on a routed session", () => {
  test("a session waiting on its own subagent leaves the pseudo entry before the wake", async () => {
    const host = await setup(makeHost(true))
    await host.fireIdle({
      background: [
        { kind: "subagent", sessionID: SID, childSessionID: "ses_child", agent: "review", description: "cold review" },
      ],
    })
    expect(host.calls).toEqual([{ providerID: "opencode", id: "cheap" }])
    expect(host.current()).toMatchObject(REAL)
  })

  test("the next idle with no background re-parks on the entry", async () => {
    const host = await setup(makeHost(false))
    await host.fireIdle({})
    expect(host.calls).toEqual([{ providerID: "opencode-decisions", id: "auto", variant: undefined }])
    expect(host.current()).toMatchObject({ providerID: "opencode-decisions", id: "auto" })
  })

  test("background owned by a child does not hold the parent off its entry", async () => {
    const host = await setup(makeHost(false))
    await host.fireIdle({
      background: [
        { kind: "subagent", sessionID: "ses_child", childSessionID: "ses_grandchild", agent: "review", description: "child job" },
      ],
    })
    expect(host.calls.length).toBe(1)
    expect(host.calls[0]).toMatchObject({ providerID: "opencode-decisions", id: "auto" })
  })
})
