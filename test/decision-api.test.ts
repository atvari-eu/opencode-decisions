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
  opts: {
    registry?: any[]
    directReply?: (url: string, body: any) => Response
    /** Captured decision-config event emits (UI-only events like `usage`). */
    events?: Array<{ name: string; data: any }>
    /** Captured host decision-API inputs, deployment pings included. */
    hostCalls?: any[]
    /** Captured decision-config rpc methods (status and friends) once registered. */
    captureMethods?: Record<string, any>
  } = {},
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
  const eventSink = opts.events
  const permissionHooks: any[] = []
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
    rpc: {
      register: async (_definition: unknown, methods: any) => {
        if (opts.captureMethods) Object.assign(opts.captureMethods, methods)
        return eventSink
          ? { events: { emit: async (name: string, data: any) => eventSink.push({ name, data }) } }
          : {}
      },
    },
    session: { hook: async () => () => undefined, get: async () => undefined, context: async () => [] },
    event: { hook: async () => () => undefined, publish: async () => undefined },
    permission: {
      hook: async (_name: string, fn: any) => {
        permissionHooks.push(fn)
        return () => undefined
      },
    },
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
          opts.hostCalls?.push(input)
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
    permissionHooks,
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

  test("the usage event rides every judgment served; a cache hit carries no latency", async () => {
    const events: Array<{ name: string; data: any }> = []
    const host = await boot(
      "vercel/s1-fast",
      async () => ({ answers: [{ type: "predicate", name: "probe", probability: 0.9 }] }),
      undefined,
      { events },
    )
    try {
      const input = {
        summary: "probe",
        state: { text: "hello" },
        questions: [{ id: "probe", type: "noul", instructions: "is this greeting?" }],
      }
      const execCtx = { sessionID: "ses_usage", signal: AbortSignal.timeout(10_000) }
      await host.decide.execute(input, execCtx)
      await host.decide.execute(input, execCtx)
      const usage = events.filter((e) => e.name === "usage")
      expect(usage.length).toBe(2)
      expect(usage[0]?.data.sessionID).toBe("ses_usage")
      expect(typeof usage[0]?.data.latency).toBe("number")
      // A cache hit is a judgment served too: the count event rides, the
      // latency does not (no model call spent).
      expect(usage[1]?.data.sessionID).toBe("ses_usage")
      expect(usage[1]?.data.latency).toBeUndefined()
    } finally {
      host.restoreFetch()
    }
  })

  test("an approvals judgment rides the same funnel: usage event + deployment verify", async () => {
    const events: Array<{ name: string; data: any }> = []
    const hostCalls: any[] = []
    const host = await boot(
      "vercel/s1-fast",
      async (input: any) => {
        const names = (input?.questions ?? []).map((q: any) => q.name)
        // The approval's noul questions (reversible/serves_task/harmful):
        // cleanly reversible, not harmful - the bars resolve to allow.
        return {
          answers: names.map((name: string) => ({
            type: "predicate",
            name,
            probability: name === "harmful" ? 0.05 : 0.95,
          })),
        }
      },
      undefined,
      { events, hostCalls },
    )
    try {
      expect(host.permissionHooks.length).toBeGreaterThan(0)
      // "edit" is not a read-only request: the fast-path cannot short-circuit
      // it, so the judgment below actually runs.
      const event: any = { effect: "ask", action: "edit", resources: ["src/x.ts"], sessionID: "ses_appr" }
      await host.permissionHooks[0](event)
      expect(event.effect).toBe("allow")
      // The judgment served through the shared funnel: one usage event for
      // this session (fresh call: it carries the latency).
      const usage = events.filter((e) => e.name === "usage")
      expect(usage.length).toBe(1)
      expect(usage[0]?.data.sessionID).toBe("ses_appr")
      expect(typeof usage[0]?.data.latency).toBe("number")
      // The deployment verify ran as part of the judgment: the deploy-check
      // ping - the call that records the verdict - preceded the approval's
      // own judgment.
      const pingIndex = hostCalls.findIndex((call) =>
        (call?.questions ?? []).some((q: any) => q.name === "deploy-check"),
      )
      const judgedIndex = hostCalls.findIndex((call) =>
        (call?.questions ?? []).some((q: any) => q.name === "reversible"),
      )
      expect(pingIndex).toBeGreaterThanOrEqual(0)
      expect(judgedIndex).toBeGreaterThan(pingIndex)
    } finally {
      host.restoreFetch()
    }
  })

  test("a judged call on a host-served ref records a healthy verdict status reflects", async () => {
    const methods: Record<string, any> = {}
    const host = await boot(
      "omlx/Citadel",
      async () => ({ answers: [{ type: "predicate", name: "probe", probability: 0.9 }] }),
      [{ providerID: "omlx", id: "Citadel", name: "Citadel", type: "decision" }],
      { captureMethods: methods },
    )
    try {
      // A host-served ref defers its setup ping, so health reads "not checked
      // yet" (ok:false, no primary verdict) before any judgment.
      const before = await methods.status({})
      expect(before.health.ok).toBe(false)
      expect(before.health.primaryChecked).toBe(false)
      // A successful judgment proves the deployment is serving: the verify ping
      // records a healthy verdict, and status then reflects ok + serving
      // (primaryChecked true, no FAULT) instead of staying "not checked yet".
      await host.decide.execute(
        {
          summary: "probe",
          state: { text: "hello" },
          questions: [{ id: "probe", type: "noul", instructions: "ok?" }],
        },
        { sessionID: "ses_health", signal: AbortSignal.timeout(10_000) },
      )
      const after = await methods.status({})
      expect(after.health.ok).toBe(true)
      expect(after.health.serving).toBe("omlx/Citadel")
      expect(after.health.primaryChecked).toBe(true)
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
})
