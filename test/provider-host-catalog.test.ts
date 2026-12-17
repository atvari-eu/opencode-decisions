// Regression: the host decision-model catalog can name a decision model for a
// provider whose registry record omits its models map. Long-context calls
// (compaction rides on them) take the direct System One transport and need
// the route derived from the provider's settings.baseURL.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"

const PREV_FETCH = globalThis.fetch
const PINNED = new Map<string, string | undefined>()
const SCRATCH: string[] = []

function pinEnv(pairs: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(pairs)) {
    if (!PINNED.has(name)) PINNED.set(name, process.env[name])
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

afterAll(() => {
  globalThis.fetch = PREV_FETCH
  for (const [name, value] of PINNED) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true })
})

interface FetchCall {
  url: string
  body: any
  headers: Record<string, string>
}

async function boot() {
  const home = mkdtempSync(join(tmpdir(), "decision-host-catalog-"))
  SCRATCH.push(home)
  pinEnv({
    PATH: "",
    XDG_DATA_HOME: home,
    DECISION_MODEL: undefined,
    OPENCODE_BIN: "/bin/false",
  })
  const calls: FetchCall[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url)
    if (target.startsWith("https://models.dev/")) {
      return new Response(JSON.stringify({ providers: {} }), { status: 200 })
    }
    if (target.startsWith("https://opencode.ai/") && !target.includes("/systemone")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    calls.push({ url: target, body, headers: { ...(init?.headers ?? {}) } })
    const answers = Object.fromEntries(
      Object.keys(body.questions ?? {}).map((id) => [id, { type: "noul", noul: 0.1 }]),
    )
    return new Response(JSON.stringify({ answers }), { status: 200 })
  }) as any

  const hooks = new Map<string, (event: any) => Promise<void>>()
  const synthetic: string[] = []
  const storage = new Map<string, any>()
  const noop = () => undefined
  const editor = () => ({
    namespace: noop,
    add: noop,
    remove: noop,
    set: noop,
    update: noop,
  })
  const transform = async (fn: any) => fn(editor())
  const decisionModels = [
    {
      providerID: "local",
      id: "demo-model",
      modelID: "demo-model",
      type: "decision",
      name: "Demo Model",
    },
  ]
  const ctx: any = {
    options: {
      model: "local/demo-model",
      screen: { enabled: false },
      approvals: false,
      tools: false,
      commands: false,
      compaction: { enabled: true, mode: "replace", summary: "transcript" },
    },
    location: { directory: "/tmp/decision-host-catalog" },
    app: { version: "2.5.1-test" },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: any) => storage.set(key, value),
      remove: async (key: string) => storage.delete(key),
    },
    session: {
      hook: async (name: string, fn: any) => {
        hooks.set(name, fn)
        return undefined
      },
      get: async () => ({}),
      context: async () => [],
      switchModel: async () => undefined,
      synthetic: async (input: any) => {
        synthetic.push(String(input?.text ?? ""))
      },
      prompt: async () => ({}),
      generate: async () => ({ text: "" }),
      command: async () => ({}),
      compact: async () => ({}),
      create: async () => ({}),
    },
    tool: { transform, hook: async () => undefined, list: async () => [] },
    command: { transform, list: async () => [] },
    model: {
      // The provider registry record omits its models map (the host's decision
      // catalog is the only source naming demo-model).
      list: async () => ({ data: decisionModels }),
      get: async () => ({ limit: { context: 200_000 } }),
      transform,
    },
    provider: {
      list: async () => ({
        data: [
          {
            id: "local",
            name: "Local",
            activation: "enabled",
            settings: {
              baseURL: "http://127.0.0.1:8080/v1",
              apiKey: "test-key",
            },
          },
        ],
      }),
      get: async () => null,
      transform,
    },
    event: {
      subscribe: async () => async function* () {},
      hook: async () => undefined,
      publish: async () => undefined,
    },
    permission: { hook: async () => undefined, askDecision: async () => null },
    integration: { transform },
    agent: { transform },
    reference: { transform },
    skill: { transform },
    mcp: { transform },
    worktree: { transform },
    websearch: { transform },
    generate: { transform },
    credential: { transform },
    rpc: { register: async () => ({ events: { emit: async () => undefined } }) },
    experimental: {
      transform,
      generate: {
        decisions: async () => {
          throw new Error("Model not found: local/demo-model")
        },
      },
    },
  }
  const stop = await (plugin as any).setup(ctx)
  return { hooks, synthetic, calls, stop }
}

describe("host-catalog decision provider without a registry models map", () => {
  test("compaction reaches the direct System One route derived from settings.baseURL", async () => {
    const { hooks, synthetic, calls, stop } = await boot()
    try {
      const filler = Array.from({ length: 6 }, (_, i) => ({
        role: i % 2 === 0 ? "assistant" : "user",
        content: [{ type: "text", text: `filler ${i}` }],
      }))
      const messages = [
        { role: "user", content: [{ type: "text", text: "Inspect the repo" }] },
        {
          role: "assistant",
          content: [
            { type: "tool-call", id: "t1", name: "read", input: { path: "src/index.ts" } },
            { type: "tool-result", id: "t1", result: { type: "text", value: "content line\n".repeat(300) } },
          ],
        },
        ...filler,
      ]
      const event: any = {
        sessionID: "ses_compaction",
        messages,
        model: { providerID: "local", id: "demo-model" },
      }
      const hook = hooks.get("compaction")
      expect(hook).toBeDefined()
      await hook!(event)

      const judged = calls.find(
        (call) =>
          call.url === "http://127.0.0.1:8080/v1/systemone" &&
          call.body.model === "demo-model" &&
          Object.keys(call.body.questions ?? {}).some((key) => key.startsWith("call_")),
      )
      expect(judged).toBeDefined()
      expect(Object.keys(judged!.body.questions ?? {})).toContain("call_t1")
      expect(judged!.headers.Authorization).toBe("Bearer test-key")
      expect(
        Object.entries(judged!.headers).some(
          ([name, value]) => name.toLowerCase() === "typesafe-danger-zone-long-context" && value === "true",
        ),
      ).toBe(true)
      expect(event.result?.summary).toContain("Prior conversation, kept verbatim")
      expect(synthetic.some((text) => text.includes("no System One endpoint"))).toBe(false)
    } finally {
      if (typeof stop === "function") stop()
    }
  })
})
