// Runtime test: decision models are discovered from the OpenCode provider
// registry, including custom providers, and are offered in /decision-models only
// for providers the host still serves. The host's enabled_providers /
// provider.use allowlist hides a denied provider's models from the picker,
// while a registry without the activation shape decides nothing (fail open).
// A pin made before the policy change still judges through its own ref.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"
import { modelListProviders } from "../src/logic"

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

async function boot(
  options: Record<string, unknown> = {},
  registry: unknown = REGISTRY,
  modelList: unknown = { data: [] },
  hostDecisions = false,
) {
  const home = mkdtempSync(join(tmpdir(), "decision-decision-discovery-"))
  SCRATCH.push(home)
  pinEnv({
    PATH: "",
    XDG_DATA_HOME: home,
    OPENCODE_BIN: undefined,
  })
  const storage = new Map<string, any>()
  const registeredTools: any[] = []
  const registeredRpc: Array<{ descriptor: any; methods: any }> = []
  const catalogCalls: any[] = []
  const providerCalls: any[] = []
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
    location: { directory: "/tmp/decision-decision-discovery", workspaceID: "ws_test" },
    tool: { transform: toolTransform, hook: async () => () => undefined },
    model: {
      transform: transformNs,
      list: async (input: any) => {
        catalogCalls.push(input)
        return typeof modelList === "function" ? modelList(input) : modelList
      },
      get: async () => null,
    },
    provider: {
      transform: transformNs,
      get: async () => null,
      list: async (input: any) => {
        providerCalls.push(input)
        return { data: typeof registry === "function" ? registry(input) : registry }
      },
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
    experimental: hostDecisions
      ? {
          transform: transformNs,
          generate: {
            decisions: async () => ({ answers: [{ type: "predicate", name: "deploy-check", probability: 1 }] }),
          },
        }
      : { transform: transformNs },
    client: {},
  }
  await (plugin as any).setup(ctx)
  const rpc = registeredRpc.find((r) => r.descriptor?.id === "decision-config")
  const decide = registeredTools.find((t) => t?.name === "judge")
  expect(rpc).toBeDefined()
  expect(decide).toBeDefined()
  return { describe: rpc!.methods.describe, set: rpc!.methods.set, decide, storage, catalogCalls, providerCalls }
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

  test("a provider missing from the model catalog is hidden even if the registry lists it", async () => {
    const restore = stubFetch()
    try {
      const other = {
        id: "other",
        name: "Other",
        activation: "enabled",
        settings: { baseURL: "http://127.0.0.1:8081/v1" },
        models: { "Other-Model": { name: "Other Model", type: "decision" } },
      }
      const host = await boot(
        {},
        [REGISTRY[0], other],
        { data: [{ providerID: "local", id: "Laya-421M", type: "decision" }] },
      )
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models.map((m: any) => m.id)).toContain("local/Laya-421M")
      expect(info.models.map((m: any) => m.id)).not.toContain("other/Other-Model")
    } finally {
      restore()
    }
  })

  test("a decision-only provider stays visible when the catalog lists decision models", async () => {
    const restore = stubFetch()
    try {
      const other = {
        id: "other",
        name: "Other",
        activation: "enabled",
        settings: { baseURL: "http://127.0.0.1:8081/v1" },
        models: { "Other-Model": { name: "Other Model", type: "decision" } },
      }
      const host = await boot({}, [REGISTRY[0], other], (input: any) => ({
        data: [
          { providerID: "local", id: "Laya-421M", type: "chat" },
          ...((input?.types ?? []).includes("decision")
            ? [{ providerID: "other", id: "Other-Model", type: "decision" }]
            : []),
        ],
      }))
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models.map((m: any) => m.id)).toContain("other/Other-Model")
    } finally {
      restore()
    }
  })

  test("host-discovered providers are labelled with their registry display names", async () => {
    const restore = stubFetch()
    try {
      const registry = [
        {
          id: "opencode",
          name: "OpenCode API",
          activation: "enabled",
          settings: { baseURL: "https://opencode.ai/zen/v1" },
          models: {},
        },
        {
          id: "vercel",
          name: "Vercel AI Gateway",
          activation: "enabled",
          settings: { baseURL: "https://ai-gateway.vercel.sh/v1" },
          models: {},
        },
      ]
      const host = await boot(
        {},
        registry,
        (input: any) => ({
          data: (input?.types ?? []).includes("decision")
            ? [
                { providerID: "opencode", id: "jev-1.13", name: "Jev 1.13", type: "decision" },
                { providerID: "vercel", id: "s1-fast", name: "S1 Fast", type: "decision" },
              ]
            : [
                { providerID: "opencode", id: "jev-1.13", type: "chat" },
                { providerID: "vercel", id: "s1-fast", type: "chat" },
              ],
        }),
        true,
      )
      const info = await host.describe({ sessionID: "ses_x" })
      expect(info.models).toContainEqual({ id: "opencode/jev-1.13", name: "Jev 1.13", group: "OpenCode API" })
      expect(info.models).toContainEqual({ id: "vercel/s1-fast", name: "S1 Fast", group: "Vercel AI Gateway" })
    } finally {
      restore()
    }
  })

  test("catalog reads are scoped to the plugin location and include decision models", async () => {
    const restore = stubFetch()
    try {
      const host = await boot()
      await host.describe({ sessionID: "ses_x" })
      expect(host.providerCalls.every((c: any) => c?.location?.directory === "/tmp/decision-decision-discovery")).toBe(true)
      const gateCall = host.catalogCalls.find((c: any) => (c?.types ?? []).includes("decision"))
      expect(gateCall?.location?.directory).toBe("/tmp/decision-decision-discovery")
    } finally {
      restore()
    }
  })

  test("modelListProviders reads envelopes, arrays and provider ids", () => {
    expect([...modelListProviders({ data: [{ providerID: "a" }] })!]).toEqual(["a"])
    expect([...modelListProviders([{ provider: { id: "b" } }])!]).toEqual(["b"])
    expect(modelListProviders({ data: [] })).toBeUndefined()
  })

  test("a failed model catalog read keeps the last gate", async () => {
    const restore = stubFetch()
    try {
      let fail = false
      const host = await boot({}, REGISTRY, () => {
        if (fail) throw new Error("model catalog unavailable")
        return { data: [{ providerID: "local", id: "Laya-421M", type: "chat" }] }
      })
      const first = await host.describe({ sessionID: "ses_x" })
      expect(first.models.map((m: any) => m.id)).toContain("local/Laya-421M")
      fail = true
      const second = await host.describe({ sessionID: "ses_x" })
      expect(second.models.map((m: any) => m.id)).toContain("local/Laya-421M")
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
