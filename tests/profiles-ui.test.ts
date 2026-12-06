import { describe, expect, it } from "vitest";
import { catalogAgent } from "../shared/catalog";
import type { AgentProfile } from "../shared/profiles";
import { hostRowLine, templateLine } from "../client/library";
import {
  cellToggled,
  changingCell,
  columnSet,
  goneItems,
  mcpSet,
  profilesForMix,
  profileSummary,
  sameProfiles,
  startingChoices,
  startingProfile,
  templateFallback,
  templateProfiles,
  unions,
} from "../client/profiles";

const claude = catalogAgent("claude")!;
const codex = catalogAgent("codex")!;
const p = (id: string, skills: string[], rules: string[] = [], mcp = true): AgentProfile => ({ id, skills, rules, mcp });

describe("profiles in the screens", () => {
  it("sums a profile up with literal counts, never a role", () => {
    expect(profileSummary(p("codex", [], [], false))).toBe(`${codex.displayName}: 0 skills, 0 rules, MCP off`);
    expect(profileSummary(p("claude", ["a", "b"], ["r"]))).toBe(`${claude.displayName}: 2 skills, 1 rule, MCP on`);
  });

  it("changes one cell, keeping the library's order, and leaves the other agents alone", () => {
    const profiles = [p("claude", ["c"]), p("codex", ["a"])];
    const next = cellToggled(profiles, "claude", "skills", "a", true, ["a", "b", "c"]);
    expect(next).toEqual([p("claude", ["a", "c"]), p("codex", ["a"])]);
    expect(cellToggled(next, "codex", "skills", "a", false, ["a", "b", "c"])).toEqual([p("claude", ["a", "c"]), p("codex", [])]);
    expect(cellToggled(profiles, "codex", "rules", "r1", true, ["r1"])).toEqual([p("claude", ["c"]), p("codex", ["a"], ["r1"])]);
  });

  it("sets a whole column: All is every listed item, None drops gone ones too", () => {
    const profiles = [p("claude", ["gone"]), p("codex", ["a"])];
    expect(columnSet(profiles, "claude", "skills", ["a", "b"], true)).toEqual([p("claude", ["a", "b"]), p("codex", ["a"])]);
    expect(columnSet(profiles, "claude", "skills", ["a", "b"], false)).toEqual([p("claude", []), p("codex", ["a"])]);
  });

  it("turns one agent's MCP on or off", () => {
    expect(mcpSet([p("claude", []), p("codex", [])], "codex", false)).toEqual([p("claude", []), p("codex", [], [], false)]);
  });

  it("follows the mix: an agent added gets the fallback, one removed loses its profile", () => {
    const profiles = [p("claude", ["a"], ["r"]), p("codex", [], [], false)];
    expect(profilesForMix(["claude", "antigravity"], profiles, () => ({ skills: ["x"], rules: [], mcp: true }))).toEqual([
      p("claude", ["a"], ["r"]),
      p("antigravity", ["x"]),
    ]);
  });

  it("reads a template's profiles, falling back to every skill and rule it has for an agent it lacks", () => {
    const template = { skills: ["a", "b"], profiles: [p("claude", ["a", "b"], ["r1"]), p("codex", [], ["r2"], false)] };
    expect(templateFallback(template)).toEqual({ skills: ["a", "b"], rules: ["r1", "r2"], mcp: true });
    expect(templateProfiles(template, ["codex", "pi"])).toEqual([p("codex", [], ["r2"], false), p("pi", ["a", "b"], ["r1", "r2"])]);
    // A template made before profiles: each agent gets its skills, no rules.
    expect(templateProfiles({ skills: ["a"], profiles: [] }, ["claude"])).toEqual([p("claude", ["a"])]);
  });

  it("finds the whole sets, what is gone, and whether anything changed", () => {
    const profiles = [p("claude", ["a", "b"], ["r1"]), p("codex", ["b", "c"], ["r2"])];
    expect(unions(profiles)).toEqual({ skills: ["a", "b", "c"], rules: ["r1", "r2"] });
    expect(goneItems(profiles, "skills", ["a", "b"])).toEqual(["c"]);
    expect(goneItems(profiles, "rules", ["r1", "r2"])).toEqual([]);
    expect(sameProfiles(profiles, [p("codex", ["c", "b"], ["r2"]), p("claude", ["b", "a"], ["r1"])])).toBe(true);
    expect(sameProfiles(profiles, [p("claude", ["a", "b"], ["r1"]), p("codex", ["b", "c"], ["r2"], false)])).toBe(false);
    expect(sameProfiles(profiles, profiles.slice(0, 1))).toBe(false);
  });

  it("names the one cell a change is applying, and none for a whole column", () => {
    const before = [p("claude", ["a"], ["r1"]), p("codex", [])];
    expect(changingCell(before, [{ id: "codex", skills: ["a"] }], "skills")).toBe("codex:a");
    expect(changingCell(before, [{ id: "claude", rules: [] }], "rules")).toBe("claude:r1");
    expect(changingCell(before, [{ id: "codex", skills: ["a", "b"] }], "skills")).toBeNull();
    expect(changingCell(before, undefined, "skills")).toBeNull();
  });

  it("gives an added agent its starting profile at Recreate", () => {
    expect(startingProfile("codex", "everything")).toBeNull();
    expect(startingProfile("codex", "clean")).toEqual({ id: "codex", skills: [], rules: [], mcp: false });
    expect(startingProfile("pi", "like:codex")).toEqual({ id: "pi", like: "codex" });
    expect(startingChoices(["claude"]).map((choice) => choice.value)).toEqual(["everything", "clean", "like:claude"]);
    expect(startingChoices([]).map((choice) => choice.value)).toEqual(["everything", "clean"]);
  });

  it("counts rules in the host and template lines only when there are some", () => {
    const row = { mode: "clone" as const, workload: "w", mix: [{ id: "claude", ref: "r", version: "1" }], template: null, mounts: [], skills: ["one"], mcp: [] };
    expect(hostRowLine({ ...row, profiles: [p("claude", ["one"], ["r1", "r2"])] })).toBe(`Clone · ${claude.displayName} · 1 skill · 2 rules · 0 MCP servers`);
    expect(hostRowLine({ ...row, profiles: null })).toBe(`Clone · ${claude.displayName} · 1 skill · 0 MCP servers`);
    const template = { agents: ["claude"], skills: [], mcp: [], memoryMiB: null, cpus: null, mode: "clone" as const, mounts: [], kubeAccess: null };
    expect(templateLine({ ...template, profiles: [p("claude", [], ["r"])] })).toBe(`Clone · ${claude.displayName} · 0 skills · 1 rule · 0 MCP servers`);
  });
});
