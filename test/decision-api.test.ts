// Host decision API tests: the plugin delegates judgments to OpenCode's own
// decision runtime on hosts that expose experimental.generate.decisions, and
// translates question/answer shapes without guessing. Fake host, no network,
// no credential store, no real OpenCode.

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"
import { fromHostDecisionAnswers, toHostDecisionQuestions } from "../src/logic"

describe("host decision question/answer translation", () => {
  test("noul becomes predicate, choice criteria become choices, score criteria become levels", () => {
    expect(
      toHostDecisionQuestions([
        { id: "q1", type: "noul", instructions: "yes or no?" },
        {
          id: "q2",
          type: "choice",
          instructions: "pick one",
          criteria: { cheap: "low cost", fast: "quick" },
        },
        { id: "q3", type: "score", instructions: "rate it", criteria: ["calm", "angry"] },
      ]),
    ).toEqual([
      { type: "predicate", name: "q1", instructions: "yes or no?" },
      {
        type: "choice",
        name: "q2",
        instructions: "pick one",
        choices: [
          { value: "cheap", description: "low cost" },
          { value: "fast", description: "quick" },
        ],
      },
      {
        type: "score",
        name: "q3",
        instructions: "rate it",
        levels: [{ label: "calm" }, { label: "angry" }],
      },
    ])
  })

  test("predicate criteria pass through as true/false descriptions", () => {
    expect(
      toHostDecisionQuestions([
        { id: "q", type: "noul", instructions: "urgent?", criteria: { true: "yes, act now", false: "no rush" } },
      ]),
    ).toEqual([
      {
        type: "predicate",
        name: "q",
        instructions: "urgent?",
        criteria: { true: "yes, act now", false: "no rush" },
      },
    ])
  })

  test("question shapes the host schema cannot carry fail closed", () => {
    expect(() =>
      toHostDecisionQuestions([{ id: "q", type: "noul", instructions: "x", criteria: { maybe: "x" } }]),
    ).toThrow(/only accepts true\/false criteria/)
    expect(() =>
      toHostDecisionQuestions([{ id: "q", type: "noul", instructions: "x", criteria: { true: 1 as any } }]),
    ).toThrow(/must be a string/)
    expect(() => toHostDecisionQuestions([{ id: "q", type: "choice", instructions: "x" }])).toThrow(/criteria map/)
    expect(() =>
      toHostDecisionQuestions([{ id: "q", type: "score", instructions: "x", criteria: [] }]),
    ).toThrow(/criteria list/)
    expect(() => toHostDecisionQuestions([{ id: "q", type: "box", instructions: "x" }])).toThrow(
      /unsupported question type/,
    )
  })

  test("malformed probabilities and scores fail closed", () => {
    expect(() => fromHostDecisionAnswers([{ type: "predicate", name: "q", probability: NaN }])).toThrow(
      /malformed probability/,
    )
    expect(() => fromHostDecisionAnswers([{ type: "score", name: "q" }])).toThrow(/malformed score/)
    expect(() => fromHostDecisionAnswers([{ type: "score", name: "q", score: "high" }])).toThrow(/malformed score/)
    expect(() => fromHostDecisionAnswers([{ type: "score", name: "q", score: Infinity }])).toThrow(/malformed score/)
  })

  test("ordered host answers map back to the name-keyed reply", () => {
    expect(
      fromHostDecisionAnswers([
        { type: "predicate", name: "q1", probability: 0.81 },
        {
          type: "choice",
          name: "q2",
          choice: "fast",
          probabilities: [
            { value: "cheap", probability: 0.2 },
            { value: "fast", probability: 0.8 },
          ],
          confidence: 0.7,
        },
        {
          type: "score",
          name: "q3",
          score: 1,
          probabilities: [
            { value: 0, label: "calm", probability: 0.3 },
            { value: 1, label: "angry", probability: 0.7 },
          ],
          confidence: 0.6,
        },
      ]),
    ).toEqual({
      q1: { type: "noul", noul: 0.81 },
      q2: {
        type: "choice",
        choice: "fast",
        probabilities: { cheap: 0.2, fast: 0.8 },
        confidence: 0.7,
      },
      q3: {
        type: "score",
        score: 1,
        probabilities: { "0": 0.3, "1": 0.7 },
        confidence: 0.6,
        legend: { "0": "calm", "1": "angry" },
      },
    })
  })

  test("refusals, unknown types, duplicates and non-arrays fail closed", () => {
    expect(() => fromHostDecisionAnswers([{ type: "error", name: "q", reason: "refusal" }])).toThrow(/refusal/)
    expect(() => fromHostDecisionAnswers([{ type: "mystery", name: "q" }])).toThrow(/unsupported answer type/)
    expect(() =>
      fromHostDecisionAnswers([
        { type: "predicate", name: "q", probability: 0.1 },
        { type: "predicate", name: "q", probability: 0.2 },
      ]),
    ).toThrow(/duplicate answer/)
    expect(() => fromHostDecisionAnswers({ q: { noul: 0.5 } })).toThrow(/no answers/)
  })
})

const PINNED: string[] = []
const SCRATCH: string[] = []

function pinEnv(pairs: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(pairs)) {
    if (!PINNED.includes(name)) PINNED.push(name)
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

afterAll(() => {
  for (const name of PINNED) delete process.env[name]
  for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true })
})

async function boot(
  model: string,
  decisions?: (input: any) => Promise<any>,
  decisionModels: any[] = [{ providerID: "vercel", id: "s1-fast", name: "S1 Fast", type: "decision" }],
  opts: { registry?: any[]; directReply?: (url: string, body: any) => Response } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "decision-decision-api-"))
  SCRATCH.push(home)
  pinEnv({ PATH: "", XDG_DATA_HOME: home, DECISION_MODEL: undefined })
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    if (opts.directReply) {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
      return opts.directReply(String(url), body)
    }
    throw new Error("no network in this test")
  }) as any
  const storage = new Map<string, any>()
  const registeredTools: any[] = []
  const noop = () => undefined
  const editor = () => ({ namespace: noop, add: (t: any) => registeredTools.push(t), remove: noop, set: noop, update: noop })
  const transform = async (fn: any) => fn(editor())
  const ctx: any = {
    options: { model },
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: any) => storage.set(k, v),
      remove: async (k: string) => storage.delete(k),
      store: async (_k: string, shard: any) => shard?.initial,
    },
    tool: { transform, hook: async () => () => undefined },
    model: { list: async () => ({ data: decisionModels }), get: async () => null, transform },
    provider: { list: async () => ({ data: opts.registry ?? [] }), get: async () => null, transform },
    rpc: { register: async () => ({}) },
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
    experimental: { transform },
  }
  if (decisions) {
    // A host answers the plugin's own availability ping before any judged
    // call; the fake host handles it so the tests exercise the real questions.
    (ctx as any).experimental = {
      transform,
      generate: {
        decisions: async (input: any) => {
          const names = (input?.questions ?? []).map((q: any) => q.name)
          if (names.length === 1 && names[0] === "deploy-check") {
            return { answers: [{ type: "predicate", name: "deploy-check", probability: 1 }] }
          }
          return decisions(input)
        },
      },
    }
  }
  await (plugin as any).setup(ctx)
  return {
    decide: registeredTools.find((t) => t?.name === "judge"),
    restoreFetch: () => {
      globalThis.fetch = prevFetch
    },
  }
}

describe("host decision transport (fake host)", () => {
  test("a catalog-only decision model is discoverable and judged through the host API", async () => {
    const calls: any[] = []
    const host = await boot("vercel/s1-fast", async (input) => {
      calls.push(input)
      return {
        answers: [
          { type: "predicate", name: "probe", probability: 0.87 },
          { type: "choice", name: "pick", choice: "b", probabilities: [{ value: "b", probability: 1 }], confidence: 1 },
        ],
      }
    })
    try {
      expect(calls.length).toBe(0) // setup must not call the readiness-gated host handler
      const result = await host.decide.execute(
        {
          summary: "probe",
          state: { text: "hello" },
          questions: [
            { id: "probe", type: "noul", instructions: "is this greeting?" },
            { id: "pick", type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } },
          ],
        },
        { sessionID: "ses_api", signal: AbortSignal.timeout(10_000) },
      )
      const content = JSON.parse(result.content)
      expect(content.answers.probe.noul).toBe(0.87)
      expect(content.answers.pick.choice).toBe("b")
      expect(calls.length).toBe(1)
      expect(calls[0].model).toEqual({ providerID: "vercel", id: "s1-fast" })
      expect(calls[0].input).toEqual([{ type: "json", value: { text: "hello" } }])
      expect(calls[0].questions.map((q: any) => q.type)).toEqual(["predicate", "choice"])
    } finally {
      host.restoreFetch()
    }
  })

  test("an unknown prefixed ref goes to the host API by provider id, never to Console", async () => {
    const calls: any[] = []
    const host = await boot("acme/m", async (input) => {
      calls.push(input)
      return { answers: [{ type: "predicate", name: "probe", probability: 0.6 }] }
    })
    try {
      const result = await host.decide.execute(
        { summary: "probe", state: "hello", questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
        { sessionID: "ses_unknown_prefix", signal: AbortSignal.timeout(10_000) },
      )
      expect(JSON.parse(result.content).answers.probe.noul).toBe(0.6)
      expect(calls.at(-1)?.model).toEqual({ providerID: "acme", id: "m" })
    } finally {
      host.restoreFetch()
    }
  })

  test("a host refusal surfaces as a failure, never as a judgment", async () => {
    const host = await boot("vercel/s1-fast", async () => ({
      answers: [{ type: "error", name: "probe", reason: "refusal", message: "declined" }],
    }))
    try {
      let thrown = ""
      try {
        await host.decide.execute(
          {
            summary: "probe",
            state: "hello",
            questions: [{ id: "probe", type: "noul", instructions: "is this greeting?" }],
          },
          { sessionID: "ses_refuse", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("refusal")
    } finally {
      host.restoreFetch()
    }
  })

  test("a host without the decision API fails closed on a catalog-only model", async () => {
    const host = await boot("vercel/s1-fast")
    try {
      // A host without experimental.generate.decisions has no route to a
      // catalog-only model: the plugin fails closed instead of guessing an
      // endpoint.
      let thrown = ""
      try {
        await host.decide.execute(
          { summary: "probe", state: "hello", questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
          { sessionID: "ses_direct", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).not.toBe("")
    } finally {
      host.restoreFetch()
    }
  })

  test("a changed host response shape demotes the host path and uses our direct logic", async () => {
    const registry = [
      {
        id: "local",
        settings: { baseURL: "http://127.0.0.1:8931/v1", apiKey: "local-key" },
        models: { m: { type: "decision" } },
      },
    ]
    let hostCalls = 0
    const direct: Array<{ url: string; body: any }> = []
    const host = await boot(
      "local/m",
      async () => {
        hostCalls += 1
        // An older/newer response shape: answers keyed by name, not an array.
        return { answers: { probe: { noul: 0.9 } } }
      },
      [],
      {
        registry,
        directReply: (url, body) => {
          direct.push({ url, body })
          return new Response(JSON.stringify({ answers: { probe: { noul: 0.42 } } }), { status: 200 })
        },
      },
    )
    try {
      const result = await host.decide.execute(
        { summary: "probe", state: "hello", questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
        { sessionID: "ses_shape", signal: AbortSignal.timeout(10_000) },
      )
      expect(JSON.parse(result.content).answers.probe.noul).toBe(0.42)
      expect(hostCalls).toBe(1)
      expect(direct.length).toBeGreaterThan(0)
      expect(direct.at(-1)!.url).toBe("http://127.0.0.1:8931/v1/systemone")
      expect(direct.at(-1)!.body.model).toBe("m")

      // The host path stays demoted: a second judgment does not call it again.
      await host.decide.execute(
        { summary: "probe", state: "again", questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
        { sessionID: "ses_shape", signal: AbortSignal.timeout(10_000) },
      )
      expect(hostCalls).toBe(1)
    } finally {
      host.restoreFetch()
    }
  })

  test("a credential failure on the host stays fail-closed and keeps the host path", async () => {
    let hostCalls = 0
    const host = await boot("vercel/s1-fast-cred", async () => {
      hostCalls += 1
      throw new Error("Generation credentials are unavailable")
    })
    try {
      for (const session of ["ses_cred1", "ses_cred2"]) {
        let thrown = ""
        try {
          await host.decide.execute(
            { summary: "probe", state: "hello", questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
            { sessionID: session, signal: AbortSignal.timeout(10_000) },
          )
        } catch (err: any) {
          thrown = String(err?.message ?? err)
        }
        expect(thrown).toContain("no credential")
      }
      expect(hostCalls).toBe(2)
    } finally {
      host.restoreFetch()
    }
  })

  test("a transient host ModelNotFound is retried before failing closed", async () => {
    let hostCalls = 0
    const host = await boot("vercel/s1-fast-retry", async () => {
      hostCalls += 1
      if (hostCalls <= 2) throw new Error("ModelNotFoundError: Model not found: vercel/s1-fast-retry")
      return { answers: [{ type: "predicate", name: "probe", probability: 0.73 }] }
    })
    try {
      const result = await host.decide.execute(
        { summary: "probe", state: "hello", questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
        { sessionID: "ses_retry", signal: AbortSignal.timeout(10_000) },
      )
      expect(JSON.parse(result.content).answers.probe.noul).toBe(0.73)
      expect(hostCalls).toBe(3)
    } finally {
      host.restoreFetch()
    }
  })

  test("a non-transient host failure is not retried", async () => {
    let hostCalls = 0
    const host = await boot("vercel/s1-fast-payment", async () => {
      hostCalls += 1
      throw new Error("decision: 402 - payment required")
    })
    try {
      let thrown = ""
      try {
        await host.decide.execute(
          { summary: "probe", state: "hello", questions: [{ id: "probe", type: "noul", instructions: "ok?" }] },
          { sessionID: "ses_payment", signal: AbortSignal.timeout(10_000) },
        )
      } catch (err: any) {
        thrown = String(err?.message ?? err)
      }
      expect(thrown).toContain("payment required")
      expect(hostCalls).toBe(1)
    } finally {
      host.restoreFetch()
    }
  })
})
