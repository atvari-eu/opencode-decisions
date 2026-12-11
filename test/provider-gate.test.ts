// Runtime test for the host provider gate on routing candidates and pools.
//
// Lived report: `"enabled_providers": ["local"]` in the OpenCode config still
// left routing pools on opencode models. The model catalog (`ctx.model.list`)
// keeps listing catalog rows of denied providers, so the plugin must consult
// the provider registry the host policy trims: a provider absent from
// `provider.list` (or marked `activation: "disabled"`) is not usable in this
// session, for pool members and candidates alike. An old registry shape
// without `activation`, or an empty/unreadable one, decides nothing (fail
// open). The gate is re-read with the catalog, since config providers
// register after user-plugin setup.
//
// The judge endpoint is a refused port (fast failure, no network), so a
// switch only happens through the last-resort emergency move to a usable
// candidate: with the gate dropping every candidate, no switch happens.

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
process.env.XDG_DATA_HOME = `/tmp/jev-gate-${process.pid}`

interface HostOptions {
  providerList?: any[] | (() => any[])
  modelList?: any[]
  routes?: Record<string, any>
  sessionModel?: string
}

const modelRow = (providerID: string, id: string, input: number) => ({
  providerID,
  id,
  enabled: true,
  type: "chat",
  capabilities: { tools: true },
  limit: { context: 1_000_000 },
  cost: { input, output: input },
  variants: [],
})

function makeHost(opts: HostOptions = {}) {
  const calls: Array<{ providerID: string; id: string; variant?: string }> = []
  const providerAdds: any[] = []
  let promptHook: ((event: any) => Promise<void>) | undefined
  let providerReads = 0
  const readProviders = (): any[] => {
    providerReads += 1
    const listed = typeof opts.providerList === "function" ? opts.providerList() : opts.providerList
    if (listed === undefined) return [{ id: "local", activation: "enabled" }]
    return listed
  }

  const noopEditor = {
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
    options: {
      screen: { enabled: false },
      routes: opts.routes ?? { default: { candidates: ["opencode/cheap"] } },
    },
    location: { directory: "/tmp/jev-provider-gate" },
    app: { version: "0.0.0-test" },
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    },
    session: {
      hook: async (name: string, fn: any) => {
        if (name === "prompt") promptHook = fn
        return undefined
      },
      get: async () => ({
        data: { model: { providerID: "opencode-decisions", id: opts.sessionModel ?? "auto" } },
      }),
      context: async () => [],
      switchModel: async (input: any) => {
        calls.push({ ...input.model })
      },
      synthetic: async () => {},
      prompt: async () => ({}),
      generate: async () => ({ text: "" }),
      command: async () => ({}),
      compact: async () => ({}),
      create: async () => ({}),
    },
    tool: {
      transform: async (cb: any) => cb(noopEditor),
      hook: async () => undefined,
      list: async () => [],
    },
    command: { transform: async (cb: any) => cb(noopEditor), list: async () => [] },
    model: {
      list: async () => ({ data: opts.modelList ?? [modelRow("opencode", "cheap", 1)] }),
      get: async () => null,
      transform: async (cb: any) => cb(noopEditor),
    },
    provider: {
      transform: async (cb: any) => cb({ ...noopEditor, add: (entry: any) => providerAdds.push(entry) }),
      get: async () => null,
      list: async () => ({ data: readProviders() }),
    },
    event: { subscribe: async function* () {}, hook: async () => undefined, publish: async () => {} },
    permission: { hook: async () => undefined, askDecision: async () => null },
    rpc: { call: async () => null },
  }

  return {
    ctx,
    calls,
    providerAdds,
    providerReads: () => providerReads,
    firePrompt: async (text: string) => {
      if (!promptHook) throw new Error("prompt hook was not registered")
      await promptHook({ sessionID: "ses_gate", prompt: { text } })
    },
  }
}

const plugin = (await import("../src/index.ts")).default

async function setup(host: ReturnType<typeof makeHost>) {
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

describe("routing respects the host's enabled providers", () => {
  test("a provider the registry denies is dropped even though the catalog lists its models", async () => {
    // enabled_providers: ["local"] removes every other provider from the
    // registry; the model catalog still lists the opencode rows.
    const host = await setup(
      makeHost({ modelList: [modelRow("opencode", "cheap", 1), modelRow("local", "local-model", 2)] }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBe(0)
  })

  test("an activation-disabled provider is dropped the same way", async () => {
    const host = await setup(
      makeHost({
        providerList: [
          { id: "opencode", activation: "disabled" },
          { id: "local", activation: "enabled" },
        ],
        modelList: [modelRow("opencode", "cheap", 1), modelRow("local", "local-model", 2)],
      }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBe(0)
  })

  test("a provider the catalog omits is dropped even when the registry enables it", async () => {
    // Registry is a superset: both providers are enabled. The catalog only
    // lists local, so the gate must still drop the opencode candidate.
    const host = await setup(
      makeHost({
        providerList: [
          { id: "opencode", activation: "enabled" },
          { id: "local", activation: "enabled" },
        ],
        modelList: [modelRow("local", "cheap", 1)],
      }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBe(0)
  })

  test("a served provider keeps routing to its catalog models", async () => {
    const host = await setup(
      makeHost({
        providerList: [
          { id: "opencode", activation: "auto" },
          { id: "local", activation: "enabled" },
        ],
      }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBeGreaterThan(0)
    expect(host.calls[0]).toMatchObject({ providerID: "opencode", id: "cheap" })
  })

  test("a registry without the activation shape decides nothing (fail open)", async () => {
    const host = await setup(makeHost({ providerList: [{ id: "munito" }] }))
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBeGreaterThan(0)
    expect(host.calls[0]).toMatchObject({ providerID: "opencode", id: "cheap" })
  })

  test("the pool filters before dedupe, so a denied cheap plan cannot hide a served one", async () => {
    // The leaderboard is provider-less: a shared id is deduped by price. The
    // Go row is cheaper here; denying it must not also discard the opencode
    // row that the host still serves.
    const host = await setup(
      makeHost({
        routes: { triage: { pool: { cheap: 1, popular: 0, strong: 0, topK: 1 } } },
        sessionModel: "triage",
        providerList: [{ id: "opencode", activation: "enabled" }],
        modelList: [modelRow("opencode", "cheap", 5), modelRow("opencode-go", "cheap", 1)],
      }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBeGreaterThan(0)
    expect(host.calls[0]).toMatchObject({ providerID: "opencode", id: "cheap" })
  })

  test("a provider registered after setup is honoured on the next prompt", async () => {
    // At setup the registry is still empty; config providers register later.
    // The gate must be re-read with the catalog rather than cached.
    let reads = 0
    const host = await setup(
      makeHost({
        providerList: () => {
          reads += 1
          return reads === 1 ? [] : [{ id: "opencode", activation: "enabled" }]
        },
      }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBeGreaterThan(0)
    expect(host.calls[0]).toMatchObject({ providerID: "opencode", id: "cheap" })
  })

  test("an unreadable registry keeps the last decidable gate", async () => {
    let reads = 0
    const host = await setup(
      makeHost({
        providerList: () => {
          reads += 1
          // the discovery read at setup also counts: keep the registry
          // decidable (opencode disabled) until the gate itself re-reads it,
          // then let the read fail
          if (reads <= 2) return [{ id: "opencode", activation: "disabled" }]
          throw new Error("registry temporarily unavailable")
        },
      }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBe(0)
  })

  test("a fallback to a denied provider is not used", async () => {
    const host = await setup(
      makeHost({
        routes: { default: { pool: false, fallback: "opencode/cheap" } },
      }),
    )
    await host.firePrompt("fix the failing test")
    expect(host.calls.length).toBe(0)
  })
})
