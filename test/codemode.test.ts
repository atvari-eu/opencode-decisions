// The `judge` tool's Code Mode projection: a short description and compact
// schemas that do not replace its chat-mode definition. Fake host, no network.

import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"
import { QUESTION_TYPES, judgeCodemodeShape, supportsCodemodeOverrides } from "../src/logic"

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

const REGISTRY = [
  {
    id: "storetest",
    settings: { baseURL: "http://127.0.0.1:8932/v1" },
    models: { m: { name: "M", type: "decision" } },
  },
]
const CATALOG = {
  providers: {
    opencode: {
      name: "OpenCode",
      models: {
        "jev-1.13-free": {
          name: "Decision Free",
          type: "decision",
          provider: { api: "https://console.test/api" },
        },
      },
    },
  },
}

async function boot(version?: string) {
  const dir = mkdtempSync(join(tmpdir(), "decision-codemode-"))
  SCRATCH.push(dir)
  const dataDir = join(dir, "opencode")
  mkdirSync(dataDir, { recursive: true })
  const db = new Database(join(dataDir, "opencode.db"))
  db.exec("CREATE TABLE auth (id TEXT, payload TEXT)")
  db.query("INSERT INTO auth (id, payload) VALUES (?, ?)").run(
    "opencode",
    JSON.stringify({
      integrationID: "storetest",
      active: true,
      value: { type: "key", key: `test-${process.pid}-abcdefghijklmnop` },
    }),
  )
  db.close()
  pinEnv({ PATH: "", XDG_DATA_HOME: dir, DECISION_MODEL: undefined, OPENCODE_BIN: "/bin/false" })
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url)
    if (target.startsWith("https://models.dev/")) return new Response(JSON.stringify(CATALOG), { status: 200 })
    if (target.startsWith("https://opencode.ai/")) return new Response(JSON.stringify({ data: [] }), { status: 200 })
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    const answers = Object.fromEntries(Object.keys(body?.questions ?? {}).map((id) => [id, { noul: 0.7 }]))
    return new Response(JSON.stringify({ answers }), { status: 200 })
  }) as any

  const registeredTools: any[] = []
  const noop = () => undefined
  const editor = () => ({ namespace: noop, add: (t: any) => registeredTools.push(t), remove: noop, set: noop, update: noop })
  const transform = async (fn: any) => fn(editor())
  const ctx: any = {
    options: { model: "storetest/m" },
    ...(version === undefined ? {} : { app: { version } }),
    storage: {
      get: async () => undefined,
      set: async () => undefined,
      remove: async () => undefined,
      store: async (_key: string, shard: any) => shard?.initial,
    },
    tool: { transform, hook: async () => () => undefined },
    provider: { list: async () => ({ data: REGISTRY }), get: async () => null, transform },
    model: { list: async () => ({ data: [] }), get: async () => null, transform },
    session: { hook: async () => () => undefined, get: async () => undefined, context: async () => [] },
    event: { hook: async () => () => undefined, publish: async () => undefined },
    permission: { hook: async () => () => undefined },
    integration: { transform },
    command: { transform },
    agent: { transform },
    reference: { transform },
    skill: { transform },
    mcp: { transform },
    worktree: { transform },
    websearch: { transform },
    generate: { transform },
    credential: { transform },
    rpc: { register: async () => ({}) },
    experimental: { transform },
  }
  await (plugin as any).setup(ctx)
  return { judge: registeredTools.find((t) => t?.name === "judge"), tools: registeredTools }
}

describe("judge Code Mode projection", () => {
  test("2.4+ hosts get a short description and compact schemas", async () => {
    const { judge, tools } = await boot("2.4.0")
    expect(judge.options.codemode).toEqual(judgeCodemodeShape())
    expect(judge.options.codemode.description).toBe(
      "Ask typed noul/choice/score questions about a state; returns probabilities",
    )
    const question = judge.options.codemode.input.properties.questions.items
    expect(question.properties.type.enum).toEqual([...QUESTION_TYPES])
    expect(judge.options.codemode.output.properties.answers).toBeDefined()
    // The internal guards stay out of Code Mode: their outputs are large.
    for (const name of ["screen", "judge_many", "decision_find"]) {
      expect(tools.find((t) => t?.name === name)?.options?.codemode).toBe(false)
    }
  })

  test("the chat-mode definition and execution are unchanged", async () => {
    const { judge } = await boot("2.4.0")
    expect(judge.description).toContain("For any explicit judgment request this is your FIRST action")
    expect(judge.input.properties.questions.items.properties.type.enum).toEqual([...QUESTION_TYPES])
    expect(typeof judge.execute).toBe("function")
    const result = await judge.execute(
      { summary: "probe", state: { probe: "state" }, questions: [{ id: "q", type: "noul", instructions: "ok?" }] },
      { sessionID: "ses_codemode", signal: AbortSignal.timeout(10_000) },
    )
    const parsed = JSON.parse(result.content)
    expect(parsed.summary).toBe("probe")
    expect(parsed.answers.q.noul).toBe(0.7)
    // Chat mode declares no output schema: the host errors on a schemaless
    // result that carries `output`, so a flag-free call returns content only.
    expect("output" in result).toBe(false)
  })

  test("Code Mode calls carry the output the projection schema declares", async () => {
    const { judge } = await boot("2.4.0")
    const result = await judge.execute(
      { summary: "probe", state: { probe: "state" }, questions: [{ id: "q", type: "noul", instructions: "ok?" }] },
      { sessionID: "ses_codemode", codemode: true, signal: AbortSignal.timeout(10_000) },
    )
    expect(result.output.summary).toBe("probe")
    expect(result.output.answers.q.noul).toBe(0.7)
    expect(typeof result.output.cached).toBe("boolean")
    expect(result.content).toBe(JSON.stringify(result.output, null, 2))
  })

  test("older hosts keep the boolean form so tool registration cannot break", async () => {
    const { judge } = await boot("2.2.5")
    expect(judge.options.codemode).toBe(true)
  })

  test("the version gate only opens on 2.4.0+", () => {
    expect(supportsCodemodeOverrides("2.4.0")).toBe(true)
    expect(supportsCodemodeOverrides("3.0.0")).toBe(true)
    expect(supportsCodemodeOverrides("2.3.9")).toBe(false)
    expect(supportsCodemodeOverrides("2.2.5")).toBe(false)
    expect(supportsCodemodeOverrides(undefined)).toBe(false)
  })
})
