// Provider deployment tests: registry-based decision-model discovery and
// endpoint derivation, credential chains, failure classification, init-fault
// composition and the surfacing titles. Pure logic, no plugin host, no network.

import { describe, expect, test } from "bun:test"
import {
  classifyDecisionFailure,
  CONSOLE_SYSTEMONE,
  credentialChain,
  decisionProvidersFromRegistry,
  registryProviderRoutes,
  deployFaultText,
  deploymentFingerprint,
  findRegistryProvider,
  inlineScreenFailure,
  decisionUserError,
  providerInfoBaseURL,
  resolveEnvTemplate,
  resolveProviderBaseURL,
  surfaceTitle,
  systemoneRoute,
} from "../src/logic"

// logic.ts stays pure: the caller supplies the environment for {env:VAR}.
const fromRegistry = (registry: unknown) => decisionProvidersFromRegistry(registry, process.env)
const fromTemplate = (value: unknown) => resolveEnvTemplate(value, process.env)

describe("decisionProvidersFromRegistry", () => {
  const local = {
    id: "local",
    name: "Local",
    settings: { baseURL: "http://127.0.0.1:8080/v1" },
    models: {
      "Laya-421M": { name: "Laya 421M", type: "decision" },
      "Kev-4B": { name: "Kev 4B", type: "decision" },
      "gemma-4": { name: "Gemma 4", type: "chat" },
    },
  }

  test("custom providers keep only decision-typed models and derive /systemone", () => {
    expect(fromRegistry([local])).toEqual([
      {
        id: "local",
        endpoint: "http://127.0.0.1:8080/v1/systemone",
        models: ["Laya-421M", "Kev-4B"],
        names: { "Laya-421M": "Laya 421M", "Kev-4B": "Kev 4B" },
        name: "Local",
      },
    ])
  })

  test("a settings.apiKey is extracted, {env:VAR} templates resolved", () => {
    process.env.DECISION_TEMPLATE_PROBE = "resolved-key"
    try {
      expect(
        fromRegistry([
          {
            id: "local",
            settings: { baseURL: "http://127.0.0.1:8080/v1", apiKey: "{env:DECISION_TEMPLATE_PROBE}" },
            models: { m: { type: "decision" } },
          },
          {
            id: "plain",
            settings: { baseURL: "http://127.0.0.1:8081/v1", apiKey: "raw-key" },
            models: { m: { type: "decision" } },
          },
          {
            id: "unset",
            settings: { baseURL: "http://127.0.0.1:8082/v1", apiKey: "{env:DECISION_TEMPLATE_UNSET_PROBE}" },
            models: { m: { type: "decision" } },
          },
        ]),
      ).toEqual([
        { id: "local", endpoint: "http://127.0.0.1:8080/v1/systemone", models: ["m"], apiKey: "resolved-key" },
        { id: "plain", endpoint: "http://127.0.0.1:8081/v1/systemone", models: ["m"], apiKey: "raw-key" },
        { id: "unset", endpoint: "http://127.0.0.1:8082/v1/systemone", models: ["m"] },
      ])
    } finally {
      delete process.env.DECISION_TEMPLATE_PROBE
    }
  })

  test("V2 ProviderRecord.provider, { data } wrappers and Map models are read", () => {
    const models = new Map([
      ["Kev-0.8B", { id: "Kev-0.8B", type: "decision" }],
      ["chat", { id: "chat", type: "chat" }],
    ])
    expect(
      fromRegistry({
        data: [{ id: "local", provider: { name: "Local", settings: { baseURL: "http://127.0.0.1:8080/v1" } }, models }],
      }),
    ).toEqual([
      {
        id: "local",
        endpoint: "http://127.0.0.1:8080/v1/systemone",
        models: ["Kev-0.8B"],
        name: "Local",
      },
    ])
  })

  test("providers without a baseURL or decision models are skipped", () => {
    expect(fromRegistry([{ id: "local", models: local.models }])).toEqual([])
    expect(
      fromRegistry([{ id: "local", settings: local.settings, models: { chat: { type: "chat" } } }]),
    ).toEqual([])
    expect(fromRegistry(undefined)).toEqual([])
  })

  test("a baseURL with an unresolved ${VAR} placeholder is skipped", () => {
    expect(
      fromRegistry([
        {
          id: "local",
          settings: { baseURL: "https://api.example.com/accounts/${EXAMPLE_ACCOUNT_ID}/v1" },
          models: { m: { type: "decision" } },
        },
      ]),
    ).toEqual([])
  })
})

describe("registryProviderRoutes", () => {
  test("keeps providers without a decision-typed models map and derives /systemone", () => {
    process.env.DECISION_ROUTE_TEMPLATE_PROBE = "route-key"
    try {
      expect(
        registryProviderRoutes(
          {
            data: [
              {
                id: "probe-local",
                provider: {
                  name: "Probe Local",
                  settings: {
                    baseURL: "http://127.0.0.1:8000/v1/",
                    apiKey: "{env:DECISION_ROUTE_TEMPLATE_PROBE}",
                  },
                },
              },
              {
                id: "chat-only",
                settings: { baseURL: "http://127.0.0.1:8080/v1" },
                models: { chat: { type: "chat" } },
              },
            ],
          },
          process.env,
        ),
      ).toEqual([
        {
          id: "probe-local",
          endpoint: "http://127.0.0.1:8000/v1/systemone",
          name: "Probe Local",
          apiKey: "route-key",
        },
        { id: "chat-only", endpoint: "http://127.0.0.1:8080/v1/systemone" },
      ])
    } finally {
      delete process.env.DECISION_ROUTE_TEMPLATE_PROBE
    }
  })

  test("skips entries without an id or usable baseURL", () => {
    expect(registryProviderRoutes(undefined, process.env)).toEqual([])
    expect(registryProviderRoutes([{ id: "missing-url", models: {} }], process.env)).toEqual([])
    expect(
      registryProviderRoutes(
        [{ id: "placeholder", settings: { baseURL: "https://x/${UNRESOLVED}/v1" } }],
        process.env,
      ),
    ).toEqual([])
  })
})

describe("provider registry reading", () => {
  test("providerInfoBaseURL reads settings.baseURL, direct or {data}-wrapped", () => {
    expect(
      providerInfoBaseURL({ id: "munito", settings: { baseURL: "https://api.example.com/v1" } }),
    ).toBe("https://api.example.com/v1")
    expect(
      providerInfoBaseURL({
        data: { id: "munito", settings: { baseURL: "https://api.example.com/v1" } },
      }),
    ).toBe("https://api.example.com/v1")
  })

  test("providerInfoBaseURL rejects unknown shapes, empty or non-string urls", () => {
    expect(providerInfoBaseURL(undefined)).toBeUndefined()
    expect(providerInfoBaseURL("munito")).toBeUndefined()
    expect(providerInfoBaseURL({ settings: {} })).toBeUndefined()
    expect(providerInfoBaseURL({ settings: { baseURL: "   " } })).toBeUndefined()
    expect(providerInfoBaseURL({ settings: { baseURL: 42 } })).toBeUndefined()
  })

  test("findRegistryProvider scans an array list by id", () => {
    const list = [
      { id: "opencode", settings: {} },
      { id: "munito", settings: { baseURL: "https://api.example.com/v1" } },
    ]
    expect(findRegistryProvider(list, "munito")).toEqual(list[1])
    expect(findRegistryProvider(list, "acme")).toBeUndefined()
  })

  test("findRegistryProvider accepts map/lists/{data}-wrapped shapes", () => {
    const entry = { id: "munito", settings: { baseURL: "https://api.example.com/v1" } }
    expect(findRegistryProvider({ munito: entry }, "munito")).toEqual(entry)
    expect(findRegistryProvider({ data: [entry] }, "munito")).toEqual(entry)
    expect(findRegistryProvider(null, "munito")).toBeUndefined()
    expect(findRegistryProvider(42, "munito")).toBeUndefined()
  })
})

describe("resolveProviderBaseURL (plugin ctx)", () => {
  const entry = { id: "munito", settings: { baseURL: "https://api.example.com/v1" } }

  test("object-shaped get({providerID}) resolves directly", async () => {
    const calls: any[] = []
    const ctx = {
      provider: { get: async (arg: any) => (calls.push(arg), { data: entry }) },
    }
    expect(await resolveProviderBaseURL(ctx, "munito")).toBe("https://api.example.com/v1")
    expect(calls).toEqual([{ providerID: "munito" }])
  })

  test("schema rejection on the object shape falls through to the legacy string shape", async () => {
    const calls: any[] = []
    const ctx = {
      provider: {
        get: async (arg: any) => {
          calls.push(arg)
          if (typeof arg !== "string") throw new Error("SchemaError(Expected object)")
          return entry
        },
      },
    }
    expect(await resolveProviderBaseURL(ctx, "munito")).toBe("https://api.example.com/v1")
    expect(calls).toEqual([{ providerID: "munito" }, "munito"])
  })

  test("both get shapes missing the id fall through to list() (array or {data}", async () => {
    for (const listValue of [[entry], { data: [entry] }]) {
      const calls: any[] = []
      const ctx = {
        provider: {
          get: async (arg: any) => {
            calls.push(arg)
            throw new Error(`Provider not found: ${typeof arg === "string" ? arg : arg.providerID}`)
          },
          list: async () => listValue,
        },
      }
      expect(await resolveProviderBaseURL(ctx, "munito")).toBe("https://api.example.com/v1")
      expect(calls).toEqual([{ providerID: "munito" }, "munito"])
    }
  })

  test("get not found twice + list without the id resolves undefined", async () => {
    const ctx = {
      provider: {
        get: async () => {
          throw new Error("Provider not found: munito")
        },
        list: async () => [{ id: "opencode", settings: {} }],
      },
    }
    expect(await resolveProviderBaseURL(ctx, "munito")).toBeUndefined()
  })

  test("a non-shape get error is loud but still falls back to list", async () => {
    const ctx = {
      provider: {
        get: async () => {
          throw new Error("boom")
        },
        list: async () => ({ munito: entry }),
      },
    }
    expect(await resolveProviderBaseURL(ctx, "munito")).toBe("https://api.example.com/v1")
  })

  test("registry entry without settings.baseURL resolves undefined", async () => {
    const ctx = {
      provider: { list: async () => [{ id: "munito" }] },
    }
    expect(await resolveProviderBaseURL(ctx, "munito")).toBeUndefined()
  })

  test("no provider namespace at all resolves undefined", async () => {
    expect(await resolveProviderBaseURL({}, "munito")).toBeUndefined()
    expect(await resolveProviderBaseURL(undefined, "munito")).toBeUndefined()
  })
})

describe("systemoneRoute", () => {
  test("appends the System One route to a deployment base", () => {
    expect(systemoneRoute("https://api.example.com/inference/v1")).toBe(
      "https://api.example.com/inference/v1/systemone",
    )
    expect(systemoneRoute("https://api.example.com/inference/v1/")).toBe(
      "https://api.example.com/inference/v1/systemone",
    )
  })

  test("a base already ending in the route stays as given", () => {
    expect(systemoneRoute("https://api.example.com/inference/v1/systemone")).toBe(
      "https://api.example.com/inference/v1/systemone",
    )
  })
})

describe("credentialChain", () => {
  test("opencode: Console chain (CLI 'opencode' integration, legacy entry)", () => {
    expect(credentialChain("opencode")).toEqual({
      cliIntegration: "opencode",
      legacyId: "opencode",
    })
  })

  test("opencode-go: same Console CLI integration, own legacy entry", () => {
    expect(credentialChain("opencode-go")).toEqual({
      cliIntegration: "opencode",
      legacyId: "opencode-go",
    })
  })

  test("configured ids pair with their own integration (CLI store lists logged-in providers)", () => {
    expect(credentialChain("local")).toEqual({
      cliIntegration: "local",
      legacyId: "local",
    })
  })

  test("no id = default Console deployment", () => {
    expect(credentialChain(undefined)).toEqual(credentialChain("opencode"))
  })

  test("a registry-passed apiKey rides the chain", () => {
    expect({ ...credentialChain("local"), apiKey: "from-registry" }).toEqual({
      apiKey: "from-registry",
      cliIntegration: "local",
      legacyId: "local",
    })
  })
})

describe("resolveEnvTemplate", () => {
  test("a literal key passes through, {env:VAR} resolves from the environment", () => {
    expect(fromTemplate("literal-key")).toBe("literal-key")
    process.env.DECISION_TEMPLATE_PROBE = "resolved-key"
    try {
      expect(fromTemplate("{env:DECISION_TEMPLATE_PROBE}")).toBe("resolved-key")
      expect(fromTemplate(" {env:DECISION_TEMPLATE_PROBE} ")).toBe("resolved-key")
      expect(fromTemplate("{env:DECISION_TEMPLATE_UNSET_PROBE}")).toBeUndefined()
    } finally {
      delete process.env.DECISION_TEMPLATE_PROBE
    }
  })

  test("empty, non-string and non-template-brace values yield nothing or literal", () => {
    expect(fromTemplate("")).toBeUndefined()
    expect(fromTemplate(undefined)).toBeUndefined()
    expect(fromTemplate("not a template")).toBe("not a template")
    expect(fromTemplate("{env:}")).toBe("{env:}")
  })
})

describe("console System One endpoint", () => {
  test("the Console chat baseURL does not serve System One - the product route is baked", () => {
    expect(CONSOLE_SYSTEMONE).toBe("https://opencode.ai/inference/systemone/v1/systemone")
    expect(systemoneRoute("https://opencode.ai/inference/openai/v1")).not.toBe(CONSOLE_SYSTEMONE)
  })
})

describe("classifyDecisionFailure", () => {
  test("400 + model diagnostic classifies as model-missing", () => {
    expect(classifyDecisionFailure("decision: upstream 400 - Model is unavailable")).toEqual({
      status: 400,
      detail: "Model is unavailable",
      kind: "model",
    })
  })

  test("credential, funds, gate buckets by status", () => {
    expect(classifyDecisionFailure("decision: 401 - credential rejected (expired key)").kind).toBe("credential")
    expect(classifyDecisionFailure("decision: 402 - insufficient funds").kind).toBe("funds")
    expect(classifyDecisionFailure("decision: 403 - endpoint refused the request").kind).toBe("gate")
  })

  test("the Console 422 upstream wrap is an outage, never a credential class", () => {
    expect(
      classifyDecisionFailure("decision: upstream 422 - Upstream request failed: Endpoint is unavailable")
        .kind,
    ).toBe("outage")
  })

  test("5xx and outage diagnostics classify as outage", () => {
    expect(classifyDecisionFailure("decision: upstream 503 - Service Unavailable").kind).toBe("outage")
  })

  test("everything else stays unknown", () => {
    // 405 < 500, no outage hint
    expect(classifyDecisionFailure("decision: upstream 405 - Method Not Allowed").kind).toBe("unknown")
    // 400 without a model-relative diagnostic
    expect(classifyDecisionFailure("decision: upstream 400 - Bad Request").kind).toBe("unknown")
    // no status code in the text
    expect(classifyDecisionFailure("decision: malformed response (no answers")).toEqual({
      status: undefined,
      detail: "",
      kind: "unknown",
    })
  })
})

describe("deployFaultText", () => {
  const fault = (kind: Parameters<typeof deployFaultText>[0], detail?: string) =>
    deployFaultText(kind, { host: "api.example.com", model: "m-1", detail })

  test("model fault names model and host, surfaces to the per-session row title", () => {
    const { message, surface } = fault("model", "unknown model")
    expect(message).toContain("m-1")
    expect(message).toContain("api.example.com")
    expect(decisionUserError(surface)?.title).toBe("decision: judgment model not available at this deployment")
  })

  test("credential, funds and gate surfaces class into the existing user-error titles", () => {
    expect(decisionUserError(fault("credential").surface)).toMatchObject({ title: expect.stringContaining("401") })
    expect(decisionUserError(fault("funds", "insufficient funds").surface)).toMatchObject({
      title: expect.stringContaining("402"),
    })
    expect(decisionUserError(fault("gate").surface)).toMatchObject({ title: expect.stringContaining("403") })
  })

  test("no-credential surface classes into the no-credential row", () => {
    expect(decisionUserError(fault("no-credential").surface)).toMatchObject({
      title: expect.stringContaining("no credential"),
    })
  })

  test("outage and unknown faults have no polished title (surfaceTitle falls back to the raw text)", () => {
    expect(decisionUserError(fault("outage", "gateway timeout").surface)).toBeUndefined()
    expect(decisionUserError(fault("unknown", "weird body").surface)).toBeUndefined()
  })

  test("no-credential message points at the registry apiKey or the CLI login", () => {
    expect(fault("no-credential").message).toContain("settings.apiKey")
    expect(fault("no-credential").message).toContain("opencode auth login")
  })

  test("no-endpoint fault names the unresolved provider id", () => {
    const Fault = deployFaultText("no-endpoint", { host: "acme", model: "m-1" })
    expect(Fault.message).toContain("acme")
  })
})

describe("surfacing", () => {
  test("surfaceTitle keeps the polished title for actionable classes", () => {
    expect(surfaceTitle("decision: 401 - credential rejected")).toBe(
      "decision: credential rejected (401) - expired session? run `opencode auth login` again",
    )
    expect(surfaceTitle("screen unavailable for shell: decision: 401 - credential rejected")).toContain("401")
  })

  test("surfaceTitle falls back to the flattened raw text otherwise", () => {
    expect(surfaceTitle("decision: upstream 500 - gateway timeout")).toBe("decision: upstream 500 - gateway timeout")
    expect(surfaceTitle("screen unavailable for webfetch:\n\tdecision: upstream unavailable - answering slow")).toBe(
      "screen unavailable for webfetch: decision: upstream unavailable - answering slow",
    )
    expect(surfaceTitle("")).toBe("")
    expect(surfaceTitle(undefined)).toBe("")
  })

  test("surfaceTitle caps long diagnostics with the tail kept", () => {
    const long = `decision: upstream 500 - ${"x".repeat(400)} END`
    const title = surfaceTitle(long)
    expect(title.length).toBeLessThanOrEqual(300) // head + elision marker + tail
    expect(title).toContain("END")
    expect(title).toContain("chars]…")
  })

  test("inlineScreenFailure: fetched web tools only", () => {
    expect(inlineScreenFailure("webfetch")).toBe(true)
    expect(inlineScreenFailure("websearch")).toBe(true)
    for (const tool of ["shell", "read", "grep", "glob", "edit", "write", "bash", "mcp__x__y"]) {
      expect(inlineScreenFailure(tool)).toBe(false)
    }
  })
})

describe("deploymentFingerprint", () => {
  test("stable per endpoint+model, differs across either", () => {
    const a = deploymentFingerprint("https://a", "m1")
    expect(deploymentFingerprint("https://a", "m1")).toBe(a)
    expect(deploymentFingerprint("https://b", "m1")).not.toBe(a)
    expect(deploymentFingerprint("https://a", "m2")).not.toBe(a)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe("decisionUserError on live deployment diagnostics", () => {
  test("the current console 400-model wrap surfaces as model-missing", () => {
    expect(
      decisionUserError("decision: upstream 400 - Upstream request failed: Model is unavailable")?.title,
    ).toBe("decision: judgment model not available at this deployment")
  })

  test("screen-failure wrapping preserves the underlying classification", () => {
    expect(
      decisionUserError("screen unavailable for shell: decision: 401 - credential rejected")?.title,
    ).toContain("401")
  })
})

