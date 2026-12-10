// Runtime test: decision models are discovered from the OpenCode provider
// registry, including custom providers, and are offered in /jev-models only
// for providers the host still serves. The host's enabled_providers /
// provider.use allowlist hides a denied provider's models from the picker,
// while a registry without the activation shape decides nothing (fail open).
// A pin made before the policy change still judges through its own ref.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"

const FETCHES: Array<{ url: string; model: unknown }> = []
const PINNED_ENV: string[] = []
const SCRATCH: string[] = []

function pinEnv(pairs: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(pairs)) {
    if (!PINNED_ENV.includes(name)) PINNED_ENV.push(name)
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

afterAll(() => {
  for (const name of PINNED_ENV) delete process.env[name]
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true })
})

const REGISTRY = [
  {
    id: "local",
    name: "Local",
    activation: "enabled",
    settings: { baseURL: "http://127.0.0.1:8080/v1", apiKey: "local-key" },
    models: {
      "Laya-421M": { name: "Laya 421M", type: "decision" },
      "Kev-4B": { name: "Kev 4B", type: "decision" },
      "Gemma-4": { name: "Gemma 4", type: "chat" },
    },
  },
]

function stubFetch(): () => void {
  const prev = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url)
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    if (target.startsWith("https://models.dev/")) {
      return new Response(JSON.stringify({ providers: {} }), { status: 200 })
    }
    if (target.startsWith("https://opencode.ai/")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    FETCHES.push({ url: target, model: body.model })
    return new Response(JSON.stringify({ answers: { q: { noul: 0.7 } } }), { status: 200 })
  }) as any
  return () => {
    globalThis.fetch = prev
  }
}

async function boot(options: Record<string, unknown> = {}, registry: unknown = REGISTRY) {
  const home = mkdtempSync(join(tmpdir(), "jev-decision-discovery-"))
  SCRATCH.push(home)
  pinEnv({
    PATH: "",
    XDG_DATA_HOME: home,
    OPENCODE_BIN: undefined,
  })
  const storage = new Map<string, any>()
  const registeredTools: any[] = []
  const registeredRpc: Array<{ descriptor: any; methods: any }> = []
  const noop = () => undefined
  const transformNs = async (fn: any) => {
    await fn({ namespace: noop, add: noop, remove: noop, set: noop, update: noop })
  }
  const toolTransform = async (fn: any) => {
    await fn({ namespace: noop, add: (tool: any) => registeredTools.push(tool), remove: noop, set: noop, update: noop })
  }
  const ctx: any = {
    options,
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: any) => storage.set(key, value),
      remove: async (key: string) => storage.delete(key),
    },
    rpc: {
      register: async (descriptor: any, methods: any) => {
        registeredRpc.push({ descriptor, methods })
        return {}
      },
    },
    tool: { transform: toolTransform, hook: async () => () => undefined },
    model: { transform: transformNs, list: async () => ({ data: [] }), get: async () => null },
    provider: { transform: transformNs, get: async () => null, list: async () => ({ data: registry }) },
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
  await (plugin as any).setup(ctx)
  const rpc = registeredRpc.find((r) => r.descriptor?.id === "jev-config")
  const decide = registeredTools.find((t) => t?.name === "decide")
  expect(rpc).toBeDefined()
  expect(decide).toBeDefined()
  return { describe: rpc!.methods.describe, set: rpc!.methods.set, decide, storage }
}

describe("configured decision providers (fake host, no network)", () => {
  test("every served provider's decision models are offered", async () => {
    const restore = stubFetch()
    try {
      const host = await boot()
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models).toContainEqual({ id: "local/Laya-421M", name: "Laya 421M", group: "Local" })
      expect(info.models).toContainEqual({ id: "local/Kev-4B", name: "Kev 4B", group: "Local" })
      expect(info.models.map((m: any) => m.id)).not.toContain("local/Gemma-4")
    } finally {
      restore()
    }
  })

  test("a provider the host denies is hidden from the picker", async () => {
    const restore = stubFetch()
    try {
      const host = await boot({}, [{ ...REGISTRY[0], activation: "disabled" }])
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models).toEqual([])
    } finally {
      restore()
    }
  })

  test("a registry without the activation shape fails open", async () => {
    const restore = stubFetch()
    try {
      const { activation: _activation, ...entry } = REGISTRY[0] as Record<string, unknown>
      const host = await boot({}, [entry])
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models.map((m: any) => m.id)).toContain("local/Laya-421M")
    } finally {
      restore()
    }
  })

  test("a local full-id pin still judges on the derived System One route", async () => {
    const restore = stubFetch()
    try {
      const host = await boot()
      expect(await host.set({ sessionID: "ses_local", model: "local/Laya-421M" })).toEqual({
        ok: true,
      })
      FETCHES.length = 0
      await host.decide.execute(
        {
          summary: "probe",
          state: { probe: "state" },
          questions: [{ id: "q", type: "noul", instructions: "Test judgment - not a real one." }],
        },
        { sessionID: "ses_local", signal: AbortSignal.timeout(10_000) },
      )
      const call = FETCHES.find((f) => f.url === "http://127.0.0.1:8080/v1/systemone")
      expect(call).toBeDefined()
      expect(call!.model).toBe("Laya-421M")
    } finally {
      restore()
    }
  })
})
