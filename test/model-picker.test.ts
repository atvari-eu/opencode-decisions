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

  test("search flattens the groups and keeps the provider label on each hit", () => {
    const rows = pickerRows(models, ["opencode/beta"], [], "opencode/beta", "opencode")
    expect(rows.some((row) => row.kind === "header" || row.kind === "blank")).toBe(false)
    expect(rows.map((row) => (row.kind === "model" ? `${row.id}|${row.group}|${row.starred}` : ""))).toEqual([
      "opencode/beta|OpenCode|true",
      "opencode/zeta|OpenCode|false",
      "opencode-go/alpha|OpenCode Go|false",
    ])
    expect(pickerSearchHits(models, "ACME")).toEqual([{ id: "local/delta", name: "Delta", group: "Acme" }])
    expect(pickerRows(models, [], [], "", "no such model")).toEqual([])
  })

  test("the favorite shortcut label follows the highlighted row", () => {
    expect(pickerFavoriteLabel("opencode/beta", ["opencode/beta"])).toBe("unfavorite")
    expect(pickerFavoriteLabel("local/delta", ["opencode/beta"])).toBe("favorite")
    expect(pickerFavoriteLabel(undefined, [])).toBe("favorite")
  })

  test("navigation skips headers and blank rows", () => {
    const rows = pickerRows(models, ["opencode/beta"], ["opencode-go/alpha"], "opencode/beta")
    expect(pickerStep(rows, "opencode/beta", 1)).toBe("opencode-go/alpha")
    expect(pickerStep(rows, "opencode-go/alpha", -1)).toBe("opencode/beta")
    expect(pickerStep(rows, undefined, -1)).toBe("custom/free")
  })
})
