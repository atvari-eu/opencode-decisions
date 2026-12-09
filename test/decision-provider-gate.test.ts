// Runtime test: the host's `enabled_providers` allowlist applies to decision
// models, not just normal models. The policy shows up in the provider registry
// (`provider.list`): a denied provider can still have rows in the decision
// catalog and a credential in the store, so the picker, pins, and deployment
// resolution must all consult the same gate routing already uses.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"

interface Fetch {
  url: string
  auth: string | undefined
  model: unknown
  ping: boolean
}
const FETCHES: Fetch[] = []
const SANDLE_ENV: string[] = []
const SCRATCH: string[] = []

function pinEnv(pairs: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(pairs)) {
    if (!SANDLE_ENV.includes(name)) SANDLE_ENV.push(name)
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

afterAll(() => {
  for (const name of SANDLE_ENV) delete process.env[name]
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true })
})

const DECISION_CATALOG = {
  providers: {
    opencode: {
      name: "OpenCode",
      models: {
        "jev-c1": { type: "decision", name: "Console Jev", provider: { api: "https://console.test/api" } },
      },
    },
    otherp: {
      name: "Other Provider",
      models: {
        "jev-h1": { type: "decision", name: "Host One", provider: { api: "https://host.test/v1" } },
      },
    },
  },
}

const KEYS = {
  OPENCODE_API_KEY: "console-key",
  TYPESAFE_API_KEY: "host-key",
}

let restoreFetch: (() => void) | undefined

function stubFetch(): void {
  const prev = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url)
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    if (target.startsWith("https://models.dev/")) {
      return new Response(JSON.stringify(DECISION_CATALOG), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (target.startsWith("https://opencode.ai/inference/go/v1/models")) {
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    FETCHES.push({
      url: target,
      auth: (init?.headers as any)?.Authorization,
      model: body.model,
      ping: body?.questions?.["deploy-check"] !== undefined,
    })
    return new Response(JSON.stringify({ answers: { q: "yes" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as any
  restoreFetch = () => {
    globalThis.fetch = prev
  }
}

type Registry = unknown[] | Record<string, unknown>

async function boot(
  registry: Registry | (() => Registry),
  options: Record<string, unknown> = { provider: "opencode" },
  env: Record<string, string | undefined> = {},
) {
  const home = mkdtempSync(join(tmpdir(), "jev-decision-gate-"))
  SCRATCH.push(home)
  pinEnv({
    PATH: "",
    XDG_DATA_HOME: home,
    JEV_ENDPOINT: undefined,
    OPENCODE_BIN: undefined,
    OPENCODE_GO_API_KEY: undefined,
    ...KEYS,
    ...env,
  })
  const storage = new Map<string, any>()
  const registeredTools: any[] = []
  const registeredRpc: Array<{ descriptor: any; methods: any }> = []
  const noop = () => undefined
  const makeEditor = () => ({ namespace: noop, add: (tool: any) => registeredTools.push(tool), remove: noop, set: noop, update: noop })
  const transformNs = async (fn: any) => {
    await fn(makeEditor())
  }
  const ctx: any = {
    options,
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: any) => {
        storage.set(key, value)
      },
      remove: async (key: string) => storage.delete(key),
      store: async (_key: string, shard: any) => shard?.initial,
    },
    rpc: {
      register: async (descriptor: any, methods: any) => {
        registeredRpc.push({ descriptor, methods })
        return {}
      },
    },
    tool: { transform: transformNs, hook: async () => () => undefined },
    model: { transform: transformNs, list: async () => ({ data: [] }), get: async () => null },
    provider: {
      transform: transformNs,
      get: async () => null,
      list: async () => ({ data: typeof registry === "function" ? registry() : registry }),
    },
    session: {
      hook: async () => () => undefined,
      get: async () => undefined,
      context: async () => [],
      synthetic: async () => undefined,
      switchModel: async () => undefined,
    },
    event: { hook: async () => () => undefined, publish: async () => undefined },
    permission: { hook: async () => () => undefined, askDecision: async () => null },
    integration: { transform: transformNs },
    command: { transform: transformNs },
    agent: { transform: transformNs },
    reference: { transform: transformNs },
    skill: { transform: transformNs },
    mcp: { transform: transformNs },
    worktree: { transform: transformNs },
    websearch: { transform: transformNs },
    generate: { transform: transformNs },
    credential: { transform: transformNs },
    experimental: { transform: transformNs },
    client: {},
  }
  stubFetch()
  await (plugin as any).setup(ctx)
  const rpc = registeredRpc.find((r) => r.descriptor?.id === "jev-config")
  const decide = registeredTools.find((t) => t?.name === "decide")
  expect(rpc).toBeDefined()
  expect(decide).toBeDefined()
  return {
    describe: rpc!.methods.describe,
    set: rpc!.methods.set,
    decide,
    storage,
    fetches: () => [...FETCHES],
  }
}

function teardown() {
  restoreFetch?.()
  restoreFetch = undefined
}

const JUDGE_QUESTIONS = [{ id: "q1", type: "noul", instructions: "Test judgment - not a real one." }]

describe("enabled_providers applies to decision models (fake host, no network)", () => {
  test("a denied provider's decision models are not offered", async () => {
    const host = await boot([
      { id: "opencode", activation: "enabled" },
      { id: "otherp", activation: "disabled" },
    ])
    try {
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models).toEqual([{ id: "opencode/jev-c1", name: "Console Jev", group: "OpenCode" }])
    } finally {
      teardown()
    }
  })

  test("a pin to a denied provider fails closed without contacting it", async () => {
    const host = await boot([
      { id: "opencode", activation: "enabled" },
      { id: "otherp", activation: "disabled" },
    ])
    try {
      // The pin predates the policy change; the judged call must not ride the
      // denied provider's route even though the catalog still lists its model.
      host.storage.set("jev-model-pin/ses_denied", { model: "otherp/jev-h1" })
      const before = FETCHES.length
      let thrown = ""
      try {
        await host.decide.execute(
          { summary: "probe", state: { probe: "state" }, questions: JUDGE_QUESTIONS },
          { sessionID: "ses_denied", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("no endpoint resolved")
      expect(FETCHES.slice(before).some((f) => f.url.startsWith("https://host.test/"))).toBe(false)
    } finally {
      teardown()
    }
  })

  test("a denied provider cannot serve as the judgment deployment", async () => {
    const before = FETCHES.length
    const host = await boot(
      [
        { id: "opencode", activation: "enabled" },
        { id: "otherp", activation: "disabled" },
      ],
      { provider: "otherp", model: "jev-h1" },
    )
    try {
      expect(FETCHES.slice(before).some((f) => f.url.startsWith("https://host.test/"))).toBe(false)
      let thrown = ""
      try {
        await host.decide.execute(
          { summary: "probe", state: { probe: "state" }, questions: JUDGE_QUESTIONS },
          { sessionID: "ses_dep", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("no endpoint resolved")
      expect(FETCHES.slice(before).some((f) => f.url.startsWith("https://host.test/"))).toBe(false)
    } finally {
      teardown()
    }
  })

  test("a denied Console provider fails the default deployment closed", async () => {
    const host = await boot(
      [{ id: "local", activation: "enabled" }],
      { provider: "opencode", model: "jev-c1" },
    )
    try {
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models).toEqual([])
      const before = FETCHES.length
      const result = await host.set({ sessionID: "ses_x", model: "opencode/jev-c1" })
      expect(result.ok).toBe(false)
      expect(result.message).toContain("no endpoint resolved")
      expect(FETCHES.slice(before).some((f) => f.url.startsWith("https://console.test/"))).toBe(false)
    } finally {
      teardown()
    }
  })

  test("a provider denied after setup fails the deployment's own refs closed", async () => {
    // The registry is empty at setup (the documented V2 boot order), so the
    // endpoint resolves while the gate is undecided. Routing is off, so its
    // prompt-time refresh cannot be what catches the later policy change.
    let registry: Registry = []
    const host = await boot(() => registry, {
      provider: "opencode",
      model: "jev-c1",
      routes: { default: { enable: false }, review: { enable: false } },
    })
    try {
      registry = [{ id: "opencode", activation: "disabled" }]
      expect((await host.describe({ sessionID: "ses_flip" })).models).toEqual([])
      const before = FETCHES.length
      let thrown = ""
      try {
        await host.decide.execute(
          { summary: "probe", state: { probe: "state" }, questions: JUDGE_QUESTIONS },
          { sessionID: "ses_flip", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("no endpoint resolved")
      expect(FETCHES.slice(before).some((f) => f.url.startsWith("https://console.test/"))).toBe(false)
    } finally {
      teardown()
    }
  })

  test("a pin to a provider denied after setup fails closed with routing off", async () => {
    let registry: Registry = []
    const host = await boot(() => registry, {
      provider: "opencode",
      model: "jev-c1",
      routes: { default: { enable: false }, review: { enable: false } },
    })
    try {
      registry = [
        { id: "opencode", activation: "enabled" },
        { id: "otherp", activation: "disabled" },
      ]
      host.storage.set("jev-model-pin/ses_late", { model: "otherp/jev-h1" })
      const before = FETCHES.length
      let thrown = ""
      try {
        await host.decide.execute(
          { summary: "probe", state: { probe: "state" }, questions: JUDGE_QUESTIONS },
          { sessionID: "ses_late", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("no endpoint resolved")
      expect(FETCHES.slice(before).some((f) => f.url.startsWith("https://host.test/"))).toBe(false)
    } finally {
      teardown()
    }
  })

  test("a registry without the activation shape keeps every decision model", async () => {
    const host = await boot([{ id: "otherp" }, { id: "opencode" }])
    try {
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models.map((m: any) => m.id)).toEqual(["opencode/jev-c1", "otherp/jev-h1"])
    } finally {
      teardown()
    }
  })
})
