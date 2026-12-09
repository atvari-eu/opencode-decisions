// A host store-change event invalidates the plugin's cached store material.
// Fake host, scratch sqlite store, no network and no subprocess.

import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"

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
      models: { "jev-1.13-free": { name: "Jev Free", type: "decision", provider: { api: "https://console.test/api" } } },
    },
  },
}

describe("host store-change events", () => {
  test("credential.updated forces a fresh store read on the next judgment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-store-event-"))
    SCRATCH.push(dir)
    const dataDir = join(dir, "opencode")
    mkdirSync(dataDir, { recursive: true })
    const dbPath = join(dataDir, "opencode.db")
    const db = new Database(dbPath)
    db.exec("CREATE TABLE auth (id TEXT, payload TEXT)")
    const first = `v1-${process.pid}-abcdefghijklmnop`
    const second = `v2-${process.pid}-qrstuvwxyzabcdef`
    const row = (value: string) =>
      JSON.stringify({ integrationID: "storetest", active: true, value: { type: "key", key: value } })
    db.query("INSERT INTO auth (id, payload) VALUES (?, ?)").run("opencode", row(first))
    db.close()

    pinEnv({ PATH: "", XDG_DATA_HOME: dir, JEV_MODEL: undefined, OPENCODE_BIN: "/bin/false" })
    const prevFetch = globalThis.fetch
    const authHeaders: Array<string | undefined> = []
    globalThis.fetch = (async (url: any, init: any) => {
      const target = String(url)
      if (target.startsWith("https://models.dev/")) return new Response(JSON.stringify(CATALOG), { status: 200 })
      if (target.startsWith("https://opencode.ai/")) return new Response(JSON.stringify({ data: [] }), { status: 200 })
      authHeaders.push((init?.headers as any)?.Authorization)
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
      const answers = Object.fromEntries(Object.keys(body?.questions ?? {}).map((id) => [id, { noul: 0.7 }]))
      return new Response(JSON.stringify({ answers }), { status: 200 })
    }) as any

    const queue: any[] = []
    let wake: (() => void) | undefined
    const emit = (event: any) => {
      queue.push(event)
      wake?.()
      wake = undefined
    }
    const registeredTools: any[] = []
    const noop = () => undefined
    const editor = () => ({ namespace: noop, add: (t: any) => registeredTools.push(t), remove: noop, set: noop, update: noop })
    const transform = async (fn: any) => fn(editor())
    const subscriptions: any[] = []
    const yielded: any[] = []
    const ctx: any = {
      options: { model: "storetest/m" },
      storage: {
        get: async () => undefined,
        set: async () => undefined,
        remove: async () => undefined,
        store: async (_k: string, shard: any) => shard?.initial,
      },
      tool: { transform, hook: async () => () => undefined },
      model: { list: async () => ({ data: [] }), get: async () => null, transform },
      provider: { list: async () => ({ data: REGISTRY }), get: async () => null, transform },
      rpc: { register: async () => ({}) },
      session: { hook: async () => () => undefined, get: async () => undefined, context: async () => [] },
      event: {
        hook: async () => () => undefined,
        publish: async () => undefined,
        subscribe: (options: any) => {
          subscriptions.push(options)
          if (!options?.types?.includes("credential.updated")) {
            return { async *[Symbol.asyncIterator]() {} }
          }
          const signal = options?.signal
          return {
            async *[Symbol.asyncIterator]() {
              while (!signal?.aborted) {
                while (queue.length) {
                  const item = queue.shift()
                  yielded.push(item)
                  yield item
                }
                await new Promise<void>((resolve) => {
                  wake = resolve
                  signal?.addEventListener("abort", resolve, { once: true })
                })
              }
            },
          }
        },
      },
      permission: { hook: async () => () => undefined },
      command: { transform },
      agent: { transform },
      integration: { transform },
      reference: { transform },
      skill: { transform },
      mcp: { transform },
      worktree: { transform },
      websearch: { transform },
      generate: { transform },
      credential: { transform },
      experimental: { transform },
    }

    let cleanup: (() => void) | undefined = undefined
    try {
      cleanup = await (plugin as any).setup(ctx)
      const decide = registeredTools.find((t) => t?.name === "decide")
      const ask = (state: string) =>
        decide.execute(
          { summary: "probe", state, questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
          { sessionID: "ses_store_event", signal: AbortSignal.timeout(10_000) },
        )

      await ask("first")
      expect(authHeaders.at(-1)).toBe(`Bearer ${first}`)
      expect(subscriptions.some((s) => s?.types?.includes("credential.updated"))).toBe(true)

      const update = new Database(dbPath)
      update.query("UPDATE auth SET payload = ? WHERE id = ?").run(row(second), "opencode")
      update.close()
      emit({ type: "credential.updated", data: { integrationID: "storetest" } })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(yielded.length).toBe(1)
      await ask("second")
      expect(authHeaders.at(-1)).toBe(`Bearer ${second}`)
    } finally {
      cleanup?.()
      globalThis.fetch = prevFetch
    }
  })
})
