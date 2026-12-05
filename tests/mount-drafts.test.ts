import { describe, expect, it } from "vitest";
import { blankMount, mountDrafts, mountPayload, mountProblems, mountsInvalid, recreateMounts, sameMounts } from "../client/mount-drafts";
import { hostTitle, mountLine } from "../shared/workspace";
import { hostLabel } from "../server/hosts/provision";

const row = (path: string, target = "", readOnly = false) => ({ path, target, readOnly });

describe("hostTitle", () => {
  it("is folder/branch, or the folder alone without a branch", () => {
    expect(hostTitle("/work/app", "main")).toBe("app/main");
    expect(hostTitle("/work/multi", null)).toBe("multi");
    expect(hostTitle("/work/multi/", null)).toBe("multi");
    expect(hostLabel("/work/multi", null)).toBe("sbx · multi");
  });
});

describe("mountLine", () => {
  it("names the target only when it differs, and the mode", () => {
    expect(mountLine({ path: "/w/libs", target: null, readOnly: true })).toBe("/w/libs · read-only");
    expect(mountLine({ path: "/w/api", target: "/work/api", readOnly: false })).toBe("/w/api → /work/api · read-write");
    expect(mountLine({ path: "/w/api", target: "/w/api" })).toBe("/w/api · read-write");
  });
});

describe("mount drafts", () => {
  it("ignores blank rows: an extra Add folder never blocks Create", () => {
    expect(mountsInvalid([blankMount()])).toBe(false);
    expect(mountPayload([blankMount(), row(" /w/libs ", "", true)])).toEqual([{ path: "/w/libs", readOnly: true }]);
  });

  it("asks for an absolute path without a colon, listed once", () => {
    const problems = mountProblems([row("", "/x"), row("rel/dir"), row("/a:b"), row("/w/libs"), row("/w/libs/")]);
    expect(problems.map((p) => p.path)).toEqual([
      "Enter the folder's path on this host.",
      "Must be an absolute path (starting with /).",
      "Cannot have a colon (sbx reads PATH:TARGET).",
      null,
      "Listed twice.",
    ]);
  });

  it("checks the target as the server does, and keeps targets distinct", () => {
    const problems = mountProblems([
      row("/w/a", "relative"),
      row("/w/b", "/home/agent/.paseo/x"),
      row("/w/c", "/work/x/"),
      row("/w/d", "/work/x"),
      row("/work/x"),
    ]);
    expect(problems[0].target).toMatch(/absolute/);
    expect(problems[1].target).toMatch(/\.paseo/);
    // A trailing slash is the same path in the sandbox: normalised, accepted.
    expect(problems[2].target).toBeNull();
    expect(problems[3].target).toMatch(/already uses/);
    expect(problems[4].target).toMatch(/already uses/);
  });

  it("round-trips a record's extras, and tells a change apart", () => {
    const recorded = [
      { path: "/w/libs", target: null, readOnly: true },
      { path: "/w/api", target: "/work/api", readOnly: false },
    ];
    const drafts = mountDrafts(recorded);
    expect(drafts).toEqual([row("/w/libs", "", true), row("/w/api", "/work/api")]);
    const payload = mountPayload(drafts);
    expect(payload).toEqual([{ path: "/w/libs", readOnly: true }, { path: "/w/api", target: "/work/api" }]);
    expect(sameMounts(payload, mountPayload(mountDrafts(recorded)))).toBe(true);
    expect(sameMounts(payload, mountPayload([row("/w/libs", "", false), row("/w/api", "/work/api")]))).toBe(false);
  });

  it("sends a path in the sandbox equal to the typed one (a symlink's), and counts it as none when comparing", () => {
    expect(mountPayload([row("/w/api", "/w/api/")])).toEqual([{ path: "/w/api", target: "/w/api" }]);
    expect(sameMounts([{ path: "/w/api", target: "/w/api" }], [{ path: "/w/api" }])).toBe(true);
    expect(sameMounts([{ path: "/w/api", target: "/work/api" }], [{ path: "/w/api" }])).toBe(false);
  });

  it("sends Recreate's folders only when changed, [] when all were removed", () => {
    const recorded = [{ path: "/w/libs", target: null, readOnly: true }];
    expect(recreateMounts(mountDrafts(recorded), recorded)).toBeUndefined();
    expect(recreateMounts([], recorded)).toEqual([]);
    expect(recreateMounts([blankMount()], recorded)).toEqual([]);
    expect(recreateMounts([row("/w/libs")], recorded)).toEqual([{ path: "/w/libs" }]);
    expect(recreateMounts([], [])).toBeUndefined();
  });
});
