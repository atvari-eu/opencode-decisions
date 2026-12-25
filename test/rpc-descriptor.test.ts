import { describe, expect, mock, test } from "bun:test"
import {
  DECISION_MODEL_STORE_KEY,
  DECISION_RPC_ID,
  decisionRpcClientOf,
  makeDecisionRpc,
  type DecisionModelsInfo,
  type DecisionScreenEvent,
  type DecisionSetResult,
  type DecisionStatusInfo,
  type DecisionTuiOptions,
} from "../src/rpc"
import { TOAST_EVENTS } from "../src/logic"

// Deterministic host shapes for the dynamic "@opencode/plugin/rpc" import:
// one test mocks the Rpc.define passthrough, another mocks a module without
// Rpc so the structural fallback path runs. (mock.module takes a factory.)
mock.module("@opencode/plugin/rpc", () => ({
  Rpc: { define: (definition: unknown): unknown => definition },
}))

describe("makeDecisionRpc", () => {
  test("defines the decision-config descriptor with describe/set/reset", async () => {
    const definition: any = await makeDecisionRpc()
    expect(definition.id).toBe(DECISION_RPC_ID)
    for (const method of ["describe", "set", "reset"]) {
      expect(definition.methods[method]).toBeDefined()
    }
    expect(definition.methods.describe.output.required).toContain("base")
    expect(definition.methods.describe.output.required).toContain("models")
    expect(definition.methods.set.input.required).toEqual(["sessionID", "model"])
    expect(definition.methods.reset.input.required).toEqual(["sessionID"])
    expect(definition.methods.configFault).toBeDefined()
    expect(definition.methods.status).toBeDefined()
    // The resolved-options channel the TUI half reads (server parses entry
    // options; the host hands them to the server only).
    expect(definition.methods.tuiOptions).toBeDefined()
    expect(definition.methods.tuiOptions.output.required).toEqual(["sidebar", "toasts"])
    expect(definition.methods.tuiOptions.output.properties.sidebar.type).toBe("boolean")
    expect(definition.methods.status.output.required).toContain("pools")
    const poolSchema = definition.methods.status.output.properties.pools.items
    expect(poolSchema.properties.name).toBeDefined()
    expect(poolSchema.properties.shape).toBeDefined()
    expect(poolSchema.required).not.toContain("shape")
    expect(poolSchema.properties.reason).toBeDefined()
    const rankingSchema = definition.methods.status.output.properties.ranking
    // Optional: the server omits it entirely when no Console pool exists.
    expect(definition.methods.status.output.required).not.toContain("ranking")
    expect(rankingSchema.required).toEqual(["source", "cheap", "popular", "strong", "value", "routes", "consentBlocked"])
    expect(rankingSchema.properties.routes.items.required).toEqual(["route", "review", "models"])
    expect(rankingSchema.properties.source.enum).toEqual(["live", "snapshot", "none", "unknown"])
    expect(definition.methods.status.output.properties.health.required).toEqual(["ok", "events"])
    expect(definition.methods.status.output.properties.health.properties.checkedAt).toBeDefined()
    expect(definition.methods.status.output.properties.session).toBeDefined()
    expect(definition.methods.status.output.properties.auth).toBeDefined()
  })

  test("declares the transcript-free screen event", async () => {
    const definition: any = await makeDecisionRpc()
    const screen = definition.events?.screen?.schema
    expect(screen).toBeDefined()
    expect(screen.required).toEqual(["tool", "verdict"])
    expect(screen.properties.verdict.enum).toEqual(["pass", "flagged", "unsafe", "error"])
    expect(screen.properties.call).toBeDefined()
    expect(screen.properties.preview).toBeDefined()
    expect(screen.properties.tool).toBeDefined()
    expect(screen.additionalProperties).toBe(false)
  })

  test("declares the transcript-free error event", async () => {
    const definition: any = await makeDecisionRpc()
    const error = definition.events?.error?.schema
    expect(error).toBeDefined()
    expect(error.required).toEqual(["message"])
    expect(error.additionalProperties).toBe(false)
  })

  test("declares the config and scrub UI events", async () => {
    const definition: any = await makeDecisionRpc()
    expect(definition.events?.config?.schema?.required).toEqual(["message"])
    expect(definition.events?.config?.schema?.properties?.fingerprint).toBeDefined()
    const scrub = definition.events?.scrub?.schema
    expect(scrub).toBeDefined()
    expect(scrub.required).toEqual(["kind", "hits"])
    expect(scrub.properties.kind.enum).toEqual(["tool", "prompt"])
    expect(scrub.additionalProperties).toBe(false)
  })

  test("declares the approval UI event", async () => {
    const definition: any = await makeDecisionRpc()
    const approval = definition.events?.approval?.schema
    expect(approval).toBeDefined()
    expect(approval.required).toEqual(["action", "outcome"])
    expect(approval.properties.outcome.enum).toEqual(["allow", "ask", "deny", "gate", "fail"])
    expect(approval.additionalProperties).toBe(false)
  })

  test("declares the warning UI event", async () => {
    const definition: any = await makeDecisionRpc()
    const warning = definition.events?.warning?.schema
    expect(warning).toBeDefined()
    expect(warning.required).toEqual(["message"])
    expect(warning.properties.sessionID).toBeDefined()
    expect(warning.additionalProperties).toBe(false)
  })

  test("hosts without the Rpc class fall back to the structural descriptor", async () => {
    mock.module("@opencode/plugin/rpc", () => ({ nothingHere: true }))
    try {
      const definition: any = await makeDecisionRpc()
      expect(definition.id).toBe(DECISION_RPC_ID)
      expect(definition.methods.describe).toBeDefined()
      // events ride the same structural shape so older build paths still
      // register the TUI channel when the host exposes it
      expect(definition.events.screen).toBeDefined()
      expect(definition.events.error).toBeDefined()
      expect(definition.events.config).toBeDefined()
      expect(definition.events.warning).toBeDefined()
      expect(definition.events.scrub).toBeDefined()
      expect(definition.events.approval).toBeDefined()
    } finally {
      mock.module("@opencode/plugin/rpc", () => ({
        Rpc: { define: (definition: unknown): unknown => definition },
      }))
    }
  })
})

describe("decisionRpcClientOf", () => {
  test("hands the descriptor to client.rpc and returns the subclient", async () => {
    let received: unknown
    const subclient = { describe: async () => ({}) }
    const context = {
      client: {
        rpc: (definition: unknown) => {
          received = definition
          return subclient
        },
      },
    }
    expect(await decisionRpcClientOf(context)).toBe(subclient)
    expect((received as any)?.id).toBe(DECISION_RPC_ID)
  })

  test("missing client surface degrades to undefined", async () => {
    expect(await decisionRpcClientOf({})).toBeUndefined()
    expect(await decisionRpcClientOf({ client: {} })).toBeUndefined()
  })

  test("rpc construction failures degrade to undefined", async () => {
    expect(
      await decisionRpcClientOf({
        client: {
          rpc: () => {
            throw new Error("no rpc for you")
          },
        },
      }),
    ).toBeUndefined()
  })
})

// Wire contract: the deployment validates outputs against the descriptor's
// JSON Schema and strips undeclared keys, so every field the server emits
// must be declared (health.serving/primaryChecked once were, and the TUI
// never saw them). The fixtures below enumerate the full emitted shape of
// each method/event - typed against the rpc.ts interfaces where they exist
// (the typecheck gate keeps them aligned with the TS types), static
// enumerations of the server emit sites for the event payloads. The walker
// fails on any fixture key the schema does not declare: the strip
// direction. Host-free and pure - no server, no client, no timers.
const STATUS_EMITTED: DecisionStatusInfo = {
  provider: "opencode",
  endpoint: "https://example/v1",
  model: "opencode/jev-1.13-free",
  pick: "opencode/jev-1.13-free",
  catalog: "live",
  version: "0.1.0",
  host: "2.5.1",
  session: {
    model: "anthropic/claude",
    routing: "model + effort",
    routed: "anthropic/claude#high",
    entry: "auto",
    entryTitle: "Auto (Decision)",
    agent: "build",
    profile: "build",
  },
  auth: { source: "registry", type: "key", expires: "2026-01-01T00:00:00.000Z" },
  health: {
    ok: true,
    serving: "opencode/jev-1.13-free",
    primaryChecked: true,
    fault: "deployment not checked yet",
    events: true,
    checkedAt: "2026-01-01T00:00:00.000Z",
  },
  models: [{ id: "opencode/jev-1.13-free", fault: "f", group: "g" }],
  features: [{ name: "screen", state: "on" }],
  pools: [
    {
      id: "auto",
      review: false,
      name: "Auto",
      shape: "1 popular + 1 value",
      enabled: true,
      explicit: [],
      sourced: [],
      excluded: [],
      usable: [],
      fallback: "anthropic/claude",
      reason: "none",
    },
  ],
  ranking: {
    source: "live",
    cheap: [],
    popular: [],
    strong: [],
    value: [],
    routes: [{ route: "Auto", review: false, models: [] }],
    consentBlocked: [],
    disjoint: false,
  },
}
const DESCRIBE_EMITTED: DecisionModelsInfo = {
  base: "opencode/jev-1.13-free",
  pick: "opencode/jev-1.13-free",
  models: [{ id: "x", name: "X", fault: "f", group: "g" }],
}
const SET_RESET_EMITTED: DecisionSetResult = { ok: false, message: "missing sessionID" }
const CONFIG_FAULT_EMITTED = { fault: { fingerprint: "fp", message: "m", at: "2026-01-01T00:00:00.000Z" } }
const ENTRY_REFS_EMITTED = { refs: ["a/b|k"] }
const TUI_OPTIONS_EMITTED: DecisionTuiOptions = {
  sidebar: true,
  toasts: { screen: true, error: false, config: "info", warning: "warning", scrub: "success", approval: true },
}
const SCREEN_EMITTED: DecisionScreenEvent = {
  sessionID: "s1",
  tool: "webfetch",
  label: "webfetch",
  verdict: "flagged",
  junk: 0.1,
  injection: 0.2,
  secret: 0.3,
  note: "n",
  call: "c",
  preview: "p",
}
const ROUTE_EMITTED = { sessionID: "s1", model: "p/m", variant: "high", entry: "auto" }
const ENTRIES_EMITTED = { refs: ["a/b|k"] }
const ERROR_EMITTED = { sessionID: "s1", message: "m" }
const CONFIG_EMITTED = { message: "m", fingerprint: "fp" }
const WARNING_EMITTED = { sessionID: "s1", message: "m" }
const SCRUB_EMITTED = { sessionID: "s1", kind: "tool", tool: "bash", hits: 2 }
const APPROVAL_EMITTED = {
  sessionID: "s1",
  action: "shell",
  outcome: "allow",
  resource: "git status",
  verdict: "v",
  confidence: 0.9,
  readonly: true,
  reason: "rule-allow",
}
const PERMISSION_EMITTED = { phase: "asked", requestID: "r1", sessionID: "s1", action: "shell", resource: "git status" }
const USAGE_EMITTED = { sessionID: "s1", latency: 120, kind: "shell" }

/** Fails when a fixture key is not declared by an `additionalProperties:
 * false` schema along its path - the wire-strip direction. Recurses through
 * nested objects and array items. */
function assertEmittedShape(schema: any, value: any, path: string): void {
  if (value === null || typeof value !== "object") return
  if (Array.isArray(value)) {
    if (schema?.items) for (const item of value) assertEmittedShape(schema.items, item, `${path}[]`)
    return
  }
  const props: Record<string, any> = schema?.properties ?? {}
  if (schema?.additionalProperties === false) {
    const declared = Object.keys(props)
    for (const key of Object.keys(value)) {
      expect(declared, `undeclared key "${path}.${key}" would be stripped on the wire`).toContain(key)
    }
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const sub =
      props[key] ?? (schema?.additionalProperties && typeof schema.additionalProperties === "object" ? schema.additionalProperties : undefined)
    if (sub) assertEmittedShape(sub, child, `${path}.${key}`)
  }
}

describe("wire contract: emitted shapes stay declared", () => {
  test("the status output declares every emitted field, health included", async () => {
    const definition: any = await makeDecisionRpc()
    assertEmittedShape(definition.methods.status.output, STATUS_EMITTED, "status")
    // The runtime-confirmed regression: health's serving/primaryChecked.
    const health = definition.methods.status.output.properties.health.properties
    for (const key of ["ok", "serving", "primaryChecked", "fault", "events", "checkedAt"]) {
      expect(Object.keys(health), `health.${key} missing from the wire schema`).toContain(key)
    }
    // The conditionally emitted top-level optional fields.
    for (const key of ["pick", "version", "host", "session", "auth", "ranking"]) {
      expect(definition.methods.status.output.properties[key], `status.${key} missing`).toBeDefined()
    }
  })

  test("every method output schema covers its emitted shape", async () => {
    const definition: any = await makeDecisionRpc()
    assertEmittedShape(definition.methods.describe.output, DESCRIBE_EMITTED, "describe")
    assertEmittedShape(definition.methods.set.output, SET_RESET_EMITTED, "set")
    assertEmittedShape(definition.methods.reset.output, SET_RESET_EMITTED, "reset")
    assertEmittedShape(definition.methods.configFault.output, CONFIG_FAULT_EMITTED, "configFault")
    assertEmittedShape(definition.methods.entryRefs.output, ENTRY_REFS_EMITTED, "entryRefs")
    assertEmittedShape(definition.methods.tuiOptions.output, TUI_OPTIONS_EMITTED, "tuiOptions")
  })

  test("every event schema covers its emitted shape", async () => {
    const definition: any = await makeDecisionRpc()
    const cases: Array<[string, unknown]> = [
      ["screen", SCREEN_EMITTED],
      ["route", ROUTE_EMITTED],
      ["entries", ENTRIES_EMITTED],
      ["error", ERROR_EMITTED],
      ["config", CONFIG_EMITTED],
      ["warning", WARNING_EMITTED],
      ["scrub", SCRUB_EMITTED],
      ["approval", APPROVAL_EMITTED],
      ["permission", PERMISSION_EMITTED],
      ["usage", USAGE_EMITTED],
    ]
    for (const [name, emitted] of cases) {
      const schema = definition.events?.[name]?.schema
      expect(schema, `event "${name}" has no schema`).toBeDefined()
      assertEmittedShape(schema, emitted, name)
    }
  })

  test("the tuiOptions toast schema declares exactly TOAST_EVENTS", async () => {
    const definition: any = await makeDecisionRpc()
    const toasts = definition.methods?.tuiOptions?.output?.properties?.toasts
    expect(toasts).toBeDefined()
    // The wire schema's toast property set equals the parser's event set: a
    // new toast event without a schema key would be stripped on the wire.
    expect(Object.keys(toasts.properties).sort()).toEqual([...TOAST_EVENTS].sort())
  })
})

test("the label store key uses the decision prefix", () => {
  expect(DECISION_MODEL_STORE_KEY).toBe("decision-model-label")
})
