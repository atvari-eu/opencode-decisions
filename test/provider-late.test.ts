// Runtime test for the boot-ordering race: config providers can register after
// user plugin setup on some OpenCode builds. Decision targets are re-read from
// the local provider registry on every picker describe and judged call, so a
// provider that appears late is still discoverable and routable by full ref.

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

const LATE_PROVIDER = {
  id: "munito",
  settings: { baseURL: "http://127.0.0.1:8791/v1" },
  models: { "decide-v1": { name: "Decide", type: "decision" } },
}

async function boot(registry: () => unknown[]) {
  const home = mkdtempSync(join(tmpdir(), "jev-provider-late-"))
  SCRATCH.push(home)
  pinEnv({ PATH: "", XDG_DATA_HOME: home, JEV_ENDPOINT: undefined, TYPESAFE_API_KEY: "local-key" })
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url)
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    if (!target.startsWith("http://127.0.0.1:8791")) {
      return new Response(JSON.stringify({ providers: {}, data: [] }), { status: 200 })
    }
    FETCHES.push({ url: target, model: body.model })
    return new Response(JSON.stringify({ answers: { q: { noul: 0.7 } } }), { status: 200 })
  }) as any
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
    options: {},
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
    provider: { transform: transformNs, get: async () => null, list: async () => ({ data: registry() }) },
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
  return {
    describe: rpc!.methods.describe,
    set: rpc!.methods.set,
    decide,
    restoreFetch: () => {
      globalThis.fetch = prevFetch
    },
  }
}

describe("late provider registration", () => {
  test("a provider registered after setup appears in the picker and routes by full ref", async () => {
    let registry: unknown[] = []
    const host = await boot(() => registry)
    try {
      expect((await host.describe({ sessionID: "s" })).models.map((m: any) => m.id)).not.toContain(
        "munito/decide-v1",
      )
      registry = [LATE_PROVIDER]
      expect((await host.describe({ sessionID: "s" })).models).toContainEqual({
        id: "munito/decide-v1",
        name: "Decide",
        group: "munito",
      })
      expect(await host.set({ sessionID: "s", model: "munito/decide-v1" })).toEqual({ ok: true })
      FETCHES.length = 0
      await host.decide.execute(
        {
          summary: "probe",
          state: { probe: "state" },
          questions: [{ id: "q", type: "noul", instructions: "Test judgment - not a real one." }],
        },
        { sessionID: "s", signal: AbortSignal.timeout(10_000) },
      )
      expect(FETCHES[0]?.url).toBe("http://127.0.0.1:8791/v1/systemone")
      expect(FETCHES[0]?.model).toBe("decide-v1")
    } finally {
      host.restoreFetch()
    }
  })
})
