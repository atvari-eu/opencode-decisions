import { describe, expect, test } from "bun:test"
import type { AuditEntry } from "../src/audit"
import type { DecisionStatusInfo } from "../src/rpc"
import {
  effectiveModel,
  eventStats,
  rankingSection,
  statusSections,
  statusText,
} from "../src/status"

function audit(partial: Partial<AuditEntry> & { id: string; tone: AuditEntry["tone"] }): AuditEntry {
  return {
    at: 1_700_000_000_000,
    kind: "screen",
    summary: "summary",
    judged: false,
    ...partial,
  }
}

const STATUS: DecisionStatusInfo = {
  provider: "opencode",
  endpoint: "https://opencode.ai/inference/systemone/v1/systemone",
  model: "jev-1.13-free",
  pick: "jev-1.13",
  catalog: "live",
  health: { ok: false, fault: "401 unauthorized", events: true },
  models: [
    { id: "jev-1.13-free" },
    { id: "jev-1.13" },
    { id: "decision-broken", fault: "404 unknown model" },
  ],
  features: [
    { name: "screen", state: "on · annotate/notice · webfetch,websearch" },
    { name: "approvals", state: "off" },
  ],
  pools: [
    {
      id: "auto",
      review: false,
      enabled: true,
      shape: "1 cheap + 1 popular + 1 strong of the top 18",
      explicit: [],
      sourced: ["opencode/fast"],
      excluded: [],
      usable: ["opencode/fast", "opencode/cheap"],
      fallback: "opencode/cheap",
    },
    {
      id: "auto-review",
      review: true,
      enabled: true,
      explicit: ["opencode/strong"],
      sourced: [],
      excluded: ["opencode/fast"],
      usable: ["opencode/strong"],
    },
  ],
}

describe("eventStats", () => {
  test("counts severities and kinds, keeping the newest error", () => {
    const stats = eventStats([
      audit({ id: "1", tone: "ok", kind: "screen" }),
      audit({ id: "2", tone: "warn", kind: "scrub", summary: "scrubbed" }),
      audit({ id: "3", tone: "error", kind: "error", summary: "old" }),
      audit({ id: "4", tone: "error", kind: "error", summary: "new" }),
      audit({ id: "5", tone: "info", kind: "approval" }),
    ])
    expect(stats.total).toBe(5)
    expect(stats.ok).toBe(1)
    expect(stats.warn).toBe(1)
    expect(stats.error).toBe(2)
    expect(stats.info).toBe(1)
    expect(stats.kinds).toEqual([
      { kind: "screen", count: 1 },
      { kind: "error", count: 2 },
      { kind: "scrub", count: 1 },
      { kind: "approval", count: 1 },
    ])
    expect(stats.lastError?.summary).toBe("new")
  })

  test("an empty ring reports zeroes, not a crash", () => {
    expect(eventStats([])).toEqual({ total: 0, ok: 0, warn: 0, error: 0, info: 0, kinds: [] })
  })
})

describe("effectiveModel", () => {
  test("a session pin wins over the chain model", () => {
    expect(effectiveModel(STATUS)).toBe("jev-1.13")
    expect(effectiveModel({ ...STATUS, pick: undefined })).toBe("jev-1.13-free")
  })
})

describe("statusSections", () => {
  test("lays out every requested area in order", () => {
    const sections = statusSections(STATUS, [], 1_700_000_000_000)
    expect(sections.map((section) => section.title)).toEqual([
      "decision model",
      "available decision models (3)",
      "model pools",
      "health",
      "features",
      "recent events",
    ])
  })

  test("marks the current candidate and shows deployment fault and pools", () => {
    const text = statusText(STATUS, [
      audit({ id: "e", tone: "error", kind: "error", summary: "judge failed" }),
    ])
    expect(text).toContain("current: jev-1.13 (pinned for this session)")
    expect(text).toContain("chain: jev-1.13-free")
    expect(text).toContain("› jev-1.13  (current)")
    expect(text).toContain("✗ 404 unknown model")
    expect(text).toContain("auto: 2 usable")
    expect(text).toContain("pool: 1 cheap + 1 popular + 1 strong of the top 18")
    expect(text).toContain("usable: opencode/fast, opencode/cheap")
    expect(text).toContain("excluded (shared with the default pool): opencode/fast")
    expect(text).toContain("deployment: FAULT - 401 unauthorized")
    expect(text).toContain("event channel: on (decision-config rpc)")
    expect(text).toContain("screen: on · annotate/notice")
    expect(text).toContain("severity: ok 0 · warn 0 · error 1 · info 0 (1 events)")
    expect(text).toContain("last error:")
  })

  test("shows session routing, credential provenance, versions, and pool reasons", () => {
    const text = statusText(
      {
        ...STATUS,
        version: "0.1.0",
        host: "2.0.30",
        session: {
          model: "opencode-decisions/auto",
          routing: "model + effort",
          routed: "opencode/gpt-5.4-mini#high",
          entry: "auto",
          entryTitle: "Auto",
          agent: "plan",
          profile: "plan",
        },
        auth: {
          source: "cli-store",
          type: "oauth",
          expires: "2026-11-04T12:00:00.000Z",
        },
        health: { ok: true, events: true, checkedAt: "2026-11-04T11:00:00.000Z" },
        pools: [
          {
            id: "auto",
            review: false,
            enabled: true,
            explicit: [],
            sourced: [],
            excluded: [],
            usable: [],
            reason: "the Console pool lists no opencode/opencode-go chat models in this session",
          },
        ],
      },
      [],
    )
    expect(text).toContain("session: opencode-decisions/auto · routing model + effort")
    expect(text).toContain("serving: opencode/gpt-5.4-mini#high (Auto)")
    expect(text).toContain("armed by: Auto (auto)")
    expect(text).toContain("agent: plan · profile plan")
    expect(text).toContain("deployment check:")
    expect(text).toContain("credential: cli-store oauth · expires ")
    expect(text).toContain("plugin 0.1.0 · host opencode 2.0.30")
    expect(text).toContain("reason: the Console pool lists no opencode/opencode-go chat models")
  })

  test("an unregistered entry and an empty pool are explicit", () => {
    const sections = statusSections(
      {
        ...STATUS,
        pools: [
          { id: "auto", review: false, enabled: false, explicit: [], sourced: [], excluded: [], usable: [] },
          { id: "auto-review", review: true, enabled: true, explicit: [], sourced: [], excluded: [], usable: [] },
        ],
      },
      [],
    )
    const pool = sections.find((section) => section.title === "model pools")!
    expect(pool.lines.map((line) => line.text)).toContain("auto: off (entry not registered)")
    expect(pool.lines.map((line) => line.text)).toContain(
      "  no usable candidates - routing stays off for this entry",
    )
  })
})

describe("rankingSection", () => {
  const RANKING = {
    source: "live" as const,
    cheap: ["opencode/cheap", "opencode/fast", "opencode/strong"],
    popular: ["opencode/fast", "opencode/strong", "opencode/cheap"],
    strong: ["opencode/strong", "opencode/fast", "opencode/cheap"],
    value: ["opencode/strong", "opencode/cheap", "opencode/fast"],
    routes: [
      { route: "Auto", review: false, models: ["opencode/cheap"] },
      { route: "Auto Review", review: true, models: ["opencode/strong", "opencode/fast"] },
    ],
    consentBlocked: [] as string[],
    disjoint: true,
  }

  test("absent without a ranking", () => {
    expect(rankingSection(undefined, true)).toBeUndefined()
  })

  test("collapsed is a one-line summary with counts", () => {
    const section = rankingSection(RANKING, false)!
    expect(section.title).toBe("pool ranking")
    expect(section.lines).toHaveLength(1)
    expect(section.lines[0]!.text).toBe("3 models · cheap / popular / strong / value · press p to expand")
  })

  test("collapsed counts consent-blocked models", () => {
    const section = rankingSection({ ...RANKING, consentBlocked: ["opencode/promo"] }, false)!
    expect(section.lines[0]!.text).toBe(
      "3 models · cheap / popular / strong / value · 1 consent-blocked · press p to expand",
    )
  })

  test("expanded marks the entries other pools picked", () => {
    const section = rankingSection(RANKING, true)!
    const text = section.lines.map((line) => line.text)
    expect(text).toEqual([
      "leaderboard: live",
      "(route) = a route whose pool can route to this model",
      "route* = review-kind route: its models are excluded from the default cut",
      "cheap:",
      "1. opencode/cheap (Auto)",
      "2. opencode/fast (Auto Review*)",
      "3. opencode/strong (Auto Review*)",
      "popular:",
      "1. opencode/fast (Auto Review*)",
      "2. opencode/strong (Auto Review*)",
      "3. opencode/cheap (Auto)",
      "strong:",
      "1. opencode/strong (Auto Review*)",
      "2. opencode/fast (Auto Review*)",
      "3. opencode/cheap (Auto)",
      "value:",
      "1. opencode/strong (Auto Review*)",
      "2. opencode/cheap (Auto)",
      "3. opencode/fast (Auto Review*)",
    ])
  })

  test("a model two routes can use shows both labels", () => {
    const section = rankingSection(
      {
        ...RANKING,
        routes: [
          { route: "Auto Review", review: true, models: ["opencode/fast"] },
          { route: "Code", review: false, models: ["opencode/fast"] },
        ],
      },
      true,
    )!
    const text = section.lines.map((line) => line.text)
    expect(text).toContain("2. opencode/fast (Auto Review*, Code)")
  })

  test("without poolDisjoint a shared review route renders without the star", () => {
    const section = rankingSection(
      {
        ...RANKING,
        disjoint: undefined,
        routes: [
          { route: "Auto Review", review: true, models: ["opencode/fast"] },
          { route: "Auto", review: false, models: ["opencode/fast"] },
        ],
      },
      true,
    )!
    const text = section.lines.map((line) => line.text)
    expect(text).toContain("2. opencode/fast (Auto Review, Auto)")
    expect(text.join("\n")).not.toContain("route*")
  })

  test("no legend without route marks", () => {
    const section = rankingSection({ ...RANKING, routes: [] }, true)!
    const text = section.lines.map((line) => line.text)
    expect(text[1]!).toBe("cheap:")
  })

  test("expanded marks consent-blocked models the lists exclude", () => {
    const section = rankingSection({ ...RANKING, consentBlocked: ["opencode/promo", "opencode/free"] }, true)!
    const text = section.lines.map((line) => line.text)
    expect(text[text.length - 1]!).toBe("consent-blocked: opencode/promo, opencode/free")
  })

  test("an empty ranking states the leaderboard state", () => {
    const section = rankingSection(
      { source: "none", cheap: [], popular: [], strong: [], value: [], routes: [], consentBlocked: [] },
      false,
    )!
    expect(section.lines[0]!.text).toBe("0 models · leaderboard none")
  })

  test("sits between the pools and health sections, hidden when absent", () => {
    const withRanking = statusSections({ ...STATUS, ranking: RANKING }, []).map((s) => s.title)
    expect(withRanking).toEqual([
      "decision model",
      "available decision models (3)",
      "model pools",
      "pool ranking",
      "health",
      "features",
      "recent events",
    ])
    expect(statusSections(STATUS, []).map((s) => s.title)).not.toContain("pool ranking")
  })

  test("copy text carries the expanded ranking", () => {
    const text = statusText({ ...STATUS, ranking: RANKING }, [], Date.now(), true)
    expect(text).toContain("pool ranking")
    expect(text).toContain("1. opencode/strong")
  })
})
