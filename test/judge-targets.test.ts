// A ref with no registry entry must not silently judge on the Console with the
// full ref as the model id. Fake host, no network.

import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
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

async function boot(catalog: unknown, options: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jev-judge-target-"))
  SCRATCH.push(dir)
  const dataDir = join(dir, "opencode")
  mkdirSync(dataDir, { recursive: true })
  const db = new Database(join(dataDir, "opencode.db"))
  db.exec("CREATE TABLE auth (id TEXT, payload TEXT)")
  db.query("INSERT INTO auth (id, payload) VALUES (?, ?)").run(
    "opencode",
    JSON.stringify({
      integrationID: "opencode",
      active: true,
      value: { type: "key", key: `test-${process.pid}-abcdefghijklmnop` },
    }),
  )
  db.close()
  pinEnv({ PATH: "", XDG_DATA_HOME: dir, JEV_MODEL: undefined, OPENCODE_BIN: "/bin/false" })
  const calls: Array<{ url: string; model: string | undefined }> = []
  globalThis.fetch = (async (url: any, init: any) => {
    const target = String(url)
    if (target.startsWith("https://models.dev/")) {
      return new Response(JSON.stringify(catalog), { status: 200 })
    }
    if (target.startsWith("https://opencode.ai/") && !target.includes("/systemone")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    calls.push({ url: target, model: body?.model })
    const answers = Object.fromEntries(Object.keys(body?.questions ?? {}).map((id) => [id, { noul: 0.7 }]))
    return new Response(JSON.stringify({ answers }), { status: 200 })
  }) as any

  const registeredTools: any[] = []
  const noop = () => undefined
  const editor = () => ({ namespace: noop, add: (t: any) => registeredTools.push(t), remove: noop, set: noop, update: noop })
  const transform = async (fn: any) => fn(editor())
  const ctx: any = {
    options,
    storage: {
      get: async () => undefined,
      set: async () => undefined,
      remove: async () => undefined,
      store: async (_key: string, shard: any) => shard?.initial,
    },
    tool: { transform, hook: async () => () => undefined },
    provider: { list: async () => ({ data: [] }), get: async () => null, transform },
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
  return { decide: registeredTools.find((t) => t?.name === "decide"), calls }
}

test("a Console-prefixed ref keeps the baked route with a bare model id when discovery answers nothing", async () => {
  const { decide, calls } = await boot({ providers: {} }, { model: "opencode/jev-1.13-free" })
  await decide.execute(
    { summary: "probe", state: { probe: "state" }, questions: [{ id: "q", type: "noul", instructions: "ok?" }] },
    { sessionID: "ses_target", signal: AbortSignal.timeout(10_000) },
  )
  // The resolved Console route is module state shared with earlier boots, so
  // assert the model id rather than the url: it must be bare, never the ref.
  expect(calls.some((c) => c.model === "jev-1.13-free")).toBe(true)
  expect(calls.some((c) => c.model?.includes("/"))).toBe(false)
})
