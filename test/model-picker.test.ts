import { describe, expect, test } from "bun:test"
import {
  pickerFavoriteLabel,
  pickerRows,
  pickerSearchHits,
  pickerStep,
  type PickerModelRef,
} from "../src/logic"

const models: PickerModelRef[] = [
  { id: "opencode/zeta", name: "Zeta", group: "OpenCode" },
  { id: "custom/free", name: "Free One", group: "Free" },
  { id: "opencode-go/alpha", name: "Alpha", group: "OpenCode Go" },
  { id: "opencode/beta", name: "Beta", group: "OpenCode" },
  { id: "local/delta", name: "Delta", group: "Acme" },
]

describe("/jev-models dialog rows", () => {
  test("groups are Favorites, Recent, then providers in the native order", () => {
    const rows = pickerRows(models, ["opencode/beta"], ["opencode-go/alpha", "opencode/zeta"], "opencode/beta")
    expect(rows.map((row) => (row.kind === "header" ? `H:${row.label}` : row.kind === "blank" ? "" : row.id))).toEqual([
      "H:Favorites",
      "opencode/beta",
      "",
      "H:Recent",
      "opencode-go/alpha",
      "opencode/zeta",
      "",
      "H:Acme",
      "local/delta",
      "",
      "H:Free",
      "custom/free",
    ])
  })

  test("a model is never duplicated across sections", () => {
    const rows = pickerRows(models, ["opencode/beta"], ["opencode/beta", "opencode/zeta"], "")
    const ids = rows.flatMap((row) => (row.kind === "model" ? [row.id] : []))
    expect(ids).toEqual(["opencode/beta", "opencode/zeta", "opencode-go/alpha", "local/delta", "custom/free"])
  })

  test("search is flat, fuzzy and relevance-ordered like the native picker", () => {
    const rows = pickerRows(models, ["opencode/beta"], [], "opencode/beta", "opencode")
    expect(rows.some((row) => row.kind === "header" || row.kind === "blank")).toBe(false)
    expect(rows.map((row) => (row.kind === "model" ? `${row.id}|${row.group}|${row.starred}` : ""))).toEqual([
      "opencode/beta|OpenCode|true",
      "opencode/zeta|OpenCode|false",
      "opencode-go/alpha|OpenCode Go|false",
    ])
    // fuzzy: an approximate needle still matches, an empty one lists all
    expect(pickerSearchHits(models, "beta").map((model) => model.id)).toContain("opencode/beta")
    expect(pickerSearchHits(models, "").length).toBe(5)
    // the exact model name outranks a worse match under the title*2 weighting
    const alpha = pickerSearchHits(models, "alpha")
    expect(alpha[0]?.id).toBe("opencode-go/alpha")
    expect(pickerRows(models, [], [], "", "no such model")).toEqual([])
  })

  test("favorites, recent and search hits carry the muted provider inline", () => {
    const rows = pickerRows(models, ["opencode/beta"], ["opencode-go/alpha"], "")
    const inline = rows.flatMap((row) =>
      row.kind === "model" && row.showProvider ? [`${row.id}:${row.group}`] : [],
    )
    expect(inline).toEqual(["opencode/beta:OpenCode", "opencode-go/alpha:OpenCode Go"])
    const hits = pickerRows(models, [], [], "", "delta")
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ id: "local/delta", showProvider: true, group: "Acme" })
    const grouped = pickerRows(models, [], [], "")
    expect(grouped.some((row) => row.kind === "model" && row.showProvider)).toBe(false)
  })

  test("search returns every hit and weights the display title", () => {
    // fuzzysort otherwise caps at its default limit of 10 hits
    const many: PickerModelRef[] = Array.from({ length: 15 }, (_, i) => ({
      id: `p/m-${i}`,
      name: `Model ${i}`,
      group: "G",
    }))
    expect(pickerSearchHits(many, "model").length).toBe(15)
    // a nameless model's display title falls back to its ref, so both hit the
    // title weight (and the ref hit adds the id weight on top)
    const mixed: PickerModelRef[] = [{ id: "p/plain" }, { id: "p/named", name: "Plain" }]
    expect(pickerSearchHits(mixed, "plain").map((model) => model.id)).toEqual(["p/plain", "p/named"])
    // relevance, not favorites: a favorited model loses a title tie to its
    // order in the deployment's model list
    const tied: PickerModelRef[] = [
      { id: "p/a", name: "Apple" },
      { id: "p/b", name: "Bravo" },
    ]
    expect(pickerSearchHits(tied, "p").map((model) => model.id)).toEqual(["p/a", "p/b"])
  })

  test("the favorite shortcut label follows the highlighted row", () => {
    expect(pickerFavoriteLabel("opencode/beta", ["opencode/beta"])).toBe("unfavorite")
    expect(pickerFavoriteLabel("local/delta", ["opencode/beta"])).toBe("favorite")
    expect(pickerFavoriteLabel(undefined, [])).toBe("favorite")
  })

  test("navigation skips headers, blank rows and wraps at the ends", () => {
    const rows = pickerRows(models, ["opencode/beta"], ["opencode-go/alpha"], "opencode/beta")
    expect(pickerStep(rows, "opencode/beta", 1)).toBe("opencode-go/alpha")
    expect(pickerStep(rows, "opencode-go/alpha", -1)).toBe("opencode/beta")
    expect(pickerStep(rows, undefined, -1)).toBe("custom/free")
    expect(pickerStep(rows, "custom/free", 1)).toBe("opencode/beta")
    expect(pickerStep(rows, "opencode/beta", -1)).toBe("custom/free")
  })
})
