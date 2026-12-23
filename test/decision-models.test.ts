import { describe, expect, test } from "bun:test"
import {
  PICKER_DEFAULT_MODELS,
  describeModelRows,
  effectiveDecisionModel,
  decisionModelTag,
  normalizePickerModels,
  parseGoDecisionModels,
  seedDecisionBaseLabel,
  settleUnverifiedDecisionSession,
} from "../src/logic"

describe("OpenCode Go decision models", () => {
  test("parseGoDecisionModels keeps decision rows and their System One base", () => {
    const body = {
      data: [
        { id: "glm-5.3", type: "chat" },
        { id: "jev-1.16", name: "Decision 1.16", type: "decision", api: { systemone: { base_url: "https://opencode.ai/inference/go/systemone/v1" } } },
        { id: "gemini-decision-1", type: "decision" },
        { type: "decision" },
      ],
    }
    expect(parseGoDecisionModels(body)).toEqual({
      models: ["jev-1.16", "gemini-decision-1"],
      api: "https://opencode.ai/inference/go/systemone/v1",
      names: { "jev-1.16": "Decision 1.16" },
    })
    expect(parseGoDecisionModels(null)).toEqual({ models: [] })
  })

  test("describeModelRows carries the picker display name and group", () => {
    expect(
      describeModelRows([
        { id: "opencode/jev-1.13", name: "Decision 1.13", group: "OpenCode" },
        "decision-x",
      ]),
    ).toEqual([
      { id: "opencode/jev-1.13", name: "Decision 1.13", group: "OpenCode" },
      { id: "decision-x" },
    ])
  })
})

describe("normalizePickerModels", () => {
  test("absent/invalid option keeps the known defaults", () => {
    expect(normalizePickerModels(undefined)).toEqual(PICKER_DEFAULT_MODELS)
    expect(normalizePickerModels("jev-1.13")).toEqual(PICKER_DEFAULT_MODELS)
    expect(normalizePickerModels([])).toEqual(PICKER_DEFAULT_MODELS)
    expect(normalizePickerModels([42, null, {}])).toEqual(PICKER_DEFAULT_MODELS)
    expect(normalizePickerModels(["  ", ""])).toEqual(PICKER_DEFAULT_MODELS)
  })

  test("strings are trimmed, deduped in order, empties dropped", () => {
    expect(normalizePickerModels(["jev-1.13", " jev-1.13-free ", "jev-1.13", ""])).toEqual([
      "jev-1.13",
      "jev-1.13-free",
    ])
    expect(normalizePickerModels([" custom-model "])).toEqual(["custom-model"])
  })

  test("defaults copy is independent of the module constant", () => {
    const list = normalizePickerModels(undefined)
    list.push("x")
    expect(PICKER_DEFAULT_MODELS).not.toContain("x")
  })

  test("offline defaults are provider-qualified refs", () => {
    const defaults = normalizePickerModels(undefined)
    expect(defaults).toEqual([...PICKER_DEFAULT_MODELS])
    for (const id of defaults) expect(id).toMatch(/^opencode(?:-go)?\//)
  })
})

describe("effectiveDecisionModel", () => {
  test("a pin wins over the chain", () => {
    expect(effectiveDecisionModel("jev-1.13", "jev-1.13-free")).toBe("jev-1.13")
  })

  test("whitespace-only/empty/absent pins resolve to the chain", () => {
    expect(effectiveDecisionModel("   ", "chain")).toBe("chain")
    expect(effectiveDecisionModel("", "chain")).toBe("chain")
    expect(effectiveDecisionModel(undefined, "chain")).toBe("chain")
    expect(effectiveDecisionModel(42, "chain")).toBe("chain")
  })

  test("pinned value is trimmed", () => {
    expect(effectiveDecisionModel(" jev-1.13 ", "chain")).toBe("jev-1.13")
  })
})

describe("decisionModelTag", () => {
  test("strips the real jev- model prefix for display", () => {
    expect(decisionModelTag("jev-1.13-free")).toBe("(decision:1.13-free)")
    expect(decisionModelTag("jev-1.13")).toBe("(decision:1.13)")
  })

  test("custom ids stay verbatim", () => {
    expect(decisionModelTag("prod-decision-model")).toBe("(decision:prod-decision-model)")
  })

  test("empty/absent ids render nothing", () => {
    expect(decisionModelTag(undefined)).toBe("")
    expect(decisionModelTag("")).toBe("")
    expect(decisionModelTag("   ")).toBe("")
    expect(decisionModelTag(42)).toBe("")
  })

  test("degenerate 'decision-' id keeps itself visible", () => {
    expect(decisionModelTag("decision-")).toBe("(decision:decision-)")
  })

  test("a provider-prefixed decision ref drops the provider for the tag", () => {
    expect(decisionModelTag("opencode/jev-1.13-free")).toBe("(decision:1.13-free)")
    expect(decisionModelTag("opencode-go/jev-1.16")).toBe("(decision:1.16)")
  })
})

describe("describeModelRows", () => {
  test("rows without faults carry only the id", () => {
    expect(describeModelRows(["a", "b"])).toEqual([{ id: "a" }, { id: "b" }])
  })

  test("faultOf results are attached; empty faults skip the key", () => {
    const rows = describeModelRows(["a", "b", "c"], (id) => (id === "b" ? "unreachable" : undefined))
    expect(rows).toEqual([{ id: "a" }, { id: "b", fault: "unreachable" }, { id: "c" }])
    expect("fault" in describeModelRows(["b"], () => "")[0]!).toBe(false)
  })
})

describe("seedDecisionBaseLabel", () => {
  test("a missing base takes the plugin option model", () => {
    const draft: { base?: string; sessions: Record<string, string> } = { sessions: {} }
    seedDecisionBaseLabel(draft, "jev-1.13")
    expect(draft.base).toBe("jev-1.13")
  })

  test("unknown or blank options leave the draft alone; whitespace trims", () => {
    const draft: { base?: string; sessions: Record<string, string> } = { sessions: {} }
    seedDecisionBaseLabel(draft, undefined)
    seedDecisionBaseLabel(draft, 42)
    seedDecisionBaseLabel(draft, "   ")
    expect(draft.base).toBeUndefined()
    draft.base = undefined
    seedDecisionBaseLabel(draft, "  jev-1.13-free  ")
    expect(draft.base as string | undefined).toBe("jev-1.13-free")
  })

  test("a base describe already filled in is never overwritten", () => {
    const draft = { base: "jev-1.13-free", sessions: {} }
    seedDecisionBaseLabel(draft, "jev-1.13")
    expect(draft.base).toBe("jev-1.13-free")
  })
})

describe("settleUnverifiedDecisionSession", () => {
  test("an unknown session settles to the empty checked entry", () => {
    const draft: { base?: string; sessions?: Record<string, string> } = { base: "jev-1.13" }
    settleUnverifiedDecisionSession(draft, "s1")
    expect(draft.sessions).toEqual({ s1: "" })
    expect(draft.base).toBe("jev-1.13")
  })

  test("missing sessions map and existing entries (a settled pin) are kept", () => {
    const draft: { sessions?: Record<string, string> } = {}
    settleUnverifiedDecisionSession(draft, "s1")
    expect(draft.sessions).toEqual({ s1: "" })
    const pinned = { sessions: { s1: "jev-1.13-free" } }
    settleUnverifiedDecisionSession(pinned, "s1")
    expect(pinned.sessions).toEqual({ s1: "jev-1.13-free" })
  })
})
