// Runtime integration test for the multi-provider /decision-models picker: drive
// the plugin's real setup() with a fake host context - no OpenCode, no
// network (fetch is stubbed to canned catalog + System One bodies), no host
// credential store (PATH is emptied so no CLI binary spawns, XDG_DATA_HOME
// points at a fresh scratch dir so the db-backed store channel is empty).
//
// Simulated providers, each with its own System One route and credential:
//  - "opencode" (Console): decision catalog record at console.test; in this
//    host no CLI store is reachable, so its refs ping but fail closed when
//    judged - the no-credential scenario
//  - "opencode-go": decision rows on the Go models endpoint at go.test, same
//    no-credential story
//  - "otherp" (host-registered): decision catalog record at host.test, its
//    key passed through the registry as settings.apiKey "{env:HOST_TEST_KEY}"
//
// What the scenarios pin down:
//  1. describe() lists every configured provider's models as "<provider>/<id>"
//     under its own group, with the decision catalog's display names
//  2. a pinned ref pings and judges on that provider's route with that
//     provider's key, and the request body carries the bare model id
//  3. the judgment cache keys stay per (endpoint, model)
//  4. a provider without a credential is still listed but fails closed when
//     judged
//  5. a custom "models" option adds flat refs without hiding providers
//  6. the deployment's own prefix still targets the resolved deployment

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
const SANDLE_ENV: Array<string> = []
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
        "decision-c1": { type: "decision", name: "Console Decision", provider: { api: "https://console.test/api" } },
      },
    },
    otherp: {
      name: "Other Provider",
      models: {
        "decision-h1": { type: "decision", name: "Host One", provider: { api: "https://host.test/v1" } },
        "decision-h2": { type: "decision", name: "Host Two", provider: { api: "https://host.test/v1" } },
      },
    },
  },
}

const REGISTRY = [
  {
    id: "opencode",
    name: "OpenCode API",
    settings: { baseURL: "https://opencode.ai/zen/v1" },
    models: {},
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    settings: { baseURL: "https://opencode.ai/zen/go/v1" },
    models: {},
  },
  {
    id: "otherp",
    name: "Other Provider",
    settings: { baseURL: "https://host.test/v1", apiKey: "{env:HOST_TEST_KEY}" },
    models: {
      "decision-h1": { name: "Host One", type: "decision" },
      "decision-h2": { name: "Host Two", type: "decision" },
    },
  },
]

const GO_CATALOG = {
  data: [
    {
      id: "jev-1.14",
      name: "Go Decision",
      type: "decision",
      api: { systemone: { base_url: "https://go.test/sysone/v1" } },
      go: { monthly_usage: { go: 10 } },
    },
    { id: "glm-5.3", type: "chat" },
  ],
}

function stubFetch(): void {
  const prev = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url)
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    if (target.startsWith("https://models.dev/")) {
      return new Response(JSON.stringify(DECISION_CATALOG), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (target.startsWith("https://opencode.ai/inference/go/v1/models")) {
      return new Response(JSON.stringify(GO_CATALOG), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (target.startsWith("https://opencode.ai/data/")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    // Record every deployment-shaped request before answering: discovery
    // fetches are helpers, not pings, so only these land in FETCHES.
    FETCHES.push({
      url: target,
      auth: (init?.headers as any)?.Authorization,
      model: body.model,
      // toQuestionMap serializes questions keyed by id, not as an array.
      ping: body?.questions?.["deploy-check"] !== undefined,
    })
    return new Response(JSON.stringify({ answers: { q: "yes" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as any
  ;(stubFetch as any).restore = () => {
    globalThis.fetch = prev
  }
}

async function boot(options: Record<string, unknown> = {}, env: Record<string, string | undefined> = {}) {
  const home = mkdtempSync(join(tmpdir(), "decision-picker-test-"))
  SCRATCH.push(home)
  pinEnv({
    PATH: "",
    XDG_DATA_HOME: home,
    OPENCODE_BIN: undefined,
    HOST_TEST_KEY: undefined,
  })
  pinEnv(env)
  const storage = new Map<string, any>()
  const registeredTools: any[] = []
  const registeredRpc: Array<{ descriptor: any; methods: any }> = []
  const noop = () => undefined
  const makeEditor = () => ({
    namespace: noop,
    add: (tool: any) => registeredTools.push(tool),
    remove: noop,
    set: noop,
    update: noop,
  })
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
      remove: async (key: string) => {
        storage.delete(key)
      },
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
    provider: { transform: transformNs, get: async () => null, list: async () => ({ data: REGISTRY }) },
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
  await (plugin as any).setup({ ...ctx, options })
  const rpc = registeredRpc.find((r) => r.descriptor?.id === "decision-config")
  expect(rpc).toBeDefined()
  const decide = registeredTools.find((t) => t?.name === "judge")
  expect(decide).toBeDefined()
  return { ctx, storage, describe: rpc!.methods.describe, set: rpc!.methods.set, decide }
}

const KEYS = {
  HOST_TEST_KEY: "host-key",
}

const JUDGE_QUESTIONS = [{ id: "q1", type: "noul", instructions: "Test judgment - not a real one." }]

async function judge(
  decide: any,
  sessionID: string,
): Promise<{ fetches: number; content: any }> {
  const before = FETCHES.length
  const result = await decide.execute(
    { summary: "integration probe", state: { probe: "state" }, questions: JUDGE_QUESTIONS },
    { sessionID, signal: AbortSignal.timeout(10_000) },
  )
  return { fetches: FETCHES.length - before, content: JSON.parse(result.content) }
}

describe("multi-provider /decision-models picker (fake host, no network)", () => {
  test("describe lists every configured provider's decision models in groups", async () => {
    const boot1 = await boot({}, KEYS)
    try {
      const info = await boot1.describe({ sessionID: "ses_x" })
      expect(info.models).toEqual([
        { id: "opencode/decision-c1", name: "Console Decision", group: "OpenCode API" },
        { id: "opencode-go/jev-1.14", name: "Go Decision", group: "OpenCode Go" },
        { id: "otherp/decision-h1", name: "Host One", group: "Other Provider" },
        { id: "otherp/decision-h2", name: "Host Two", group: "Other Provider" },
      ])
    } finally {
      ;(stubFetch as any).restore()
    }
  })

  test("a pinned ref pings and judges on that provider's route with its own key", async () => {
    const boot1 = await boot({}, KEYS)
    try {
      const hostPings = () => FETCHES.filter((f) => f.url === "https://host.test/v1/systemone")
      const goPings = () => FETCHES.filter((f) => f.url === "https://go.test/sysone/v1/systemone")

      // The pin's ping goes to the host provider's route with its key, and
      // the request body carries the bare model id.
      expect(await boot1.set({ sessionID: "ses_a", model: "otherp/decision-h1" })).toEqual({ ok: true })
      expect(hostPings().length).toBe(1)
      expect(hostPings()[0]!.auth).toBe("Bearer host-key")
      expect(hostPings()[0]!.model).toBe("decision-h1")
      expect(hostPings()[0]!.ping).toBe(true)

      // The judged call rides the same route and key.
      const first = await judge(boot1.decide, "ses_a")
      expect(first.fetches).toBe(1)
      const judged = hostPings().at(-1)!
      expect(judged.auth).toBe("Bearer host-key")
      expect(judged.model).toBe("decision-h1")
      expect(judged.ping).toBe(false)
      expect(first.content.answers).toEqual({ q: "yes" })
      expect(first.content.cached).toBe(false)

      // A repeat is served from the judgment cache without a fetch.
      const again = await judge(boot1.decide, "ses_a")
      expect(again.fetches).toBe(0)
      expect(again.content.cached).toBe(true)

      // The Go ref judges on the Go route - the ping rides it without a
      // credential (the ping is a reachability check), but the judged call
      // fails closed: this host has no CLI store to read.
      expect(await boot1.set({ sessionID: "ses_b", model: "opencode-go/jev-1.14" })).toEqual({ ok: true })
      expect(goPings().length).toBe(1)
      expect(goPings()[0]!.auth).toBeUndefined()
      expect(goPings()[0]!.model).toBe("jev-1.14")
      let thrown = ""
      try {
        await judge(boot1.decide, "ses_b")
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("no credential")

      const cacheKeys = [...boot1.storage.keys()].filter((k) => k.startsWith("judgment/"))
      expect(cacheKeys.length).toBe(1)
      expect(new Set(cacheKeys).size).toBe(1)
    } finally {
      ;(stubFetch as any).restore()
    }
  })

  test("the deployment's own prefix still pings the resolved endpoint with the bare id", async () => {
    const boot1 = await boot({}, KEYS)
    try {
      const consolePings = () => FETCHES.filter((f) => f.url === "https://console.test/api/systemone")
      const before = consolePings().length
      expect(await boot1.set({ sessionID: "ses_own", model: "opencode/decision-c1" })).toEqual({ ok: true })
      expect(consolePings().length).toBe(before + 1)
      const ping = consolePings().at(-1)!
      expect(ping.auth).toBeUndefined()
      expect(ping.model).toBe("decision-c1")
    } finally {
      ;(stubFetch as any).restore()
    }
  })

  test("describe reports the pick it served", async () => {
    const boot1 = await boot({}, KEYS)
    try {
      await boot1.set({ sessionID: "ses_c", model: "otherp/decision-h2" })
      const info = await boot1.describe({ sessionID: "ses_c" })
      expect(info.pick).toBe("otherp/decision-h2")
    } finally {
      ;(stubFetch as any).restore()
    }
  })

  test("a provider without a registry-passed key is still listed, but cannot serve a judgment", async () => {
    const boot1 = await boot({}, {})
    try {
      const info = await boot1.describe({ sessionID: "ses_x" })
      expect(info.models.map((m: any) => m.id)).toContain("otherp/decision-h1")
      await boot1.set({ sessionID: "ses_nocred", model: "otherp/decision-h1" })
      let thrown = ""
      try {
        await boot1.decide.execute(
          { summary: "probe", state: { probe: "state" }, questions: JUDGE_QUESTIONS },
          { sessionID: "ses_nocred", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("no credential")
    } finally {
      ;(stubFetch as any).restore()
    }
  })

  test("a custom models option adds flat refs without hiding configured providers", async () => {
    const boot1 = await boot({ models: ["decision-x"] }, KEYS)
    try {
      const info = await boot1.describe({ sessionID: "ses_x" })
      expect(info.models.map((m: any) => m.id)).toContain("decision-x")
      expect(info.models.map((m: any) => m.id)).toContain("otherp/decision-h1")
    } finally {
      ;(stubFetch as any).restore()
    }
  })
})
