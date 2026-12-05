import { describe, expect, it } from "vitest";
import { compareVersions, parseSbxVersion, SBX_MINIMUM, SBX_VALIDATED, sbxVersionMessage, sbxVersionState } from "../shared/sbx-version";
import { readSbxVersion, requireSbxVersion } from "../server/hosts/sbx-version";
import type { SbxRunner } from "../server/hosts/sbx";

const answering = (stdout: string, code = 0): SbxRunner => async () => ({ code, stdout, stderr: "" });

describe("sbx version", () => {
  it("reads the version sbx prints, and nothing from a build it cannot place", () => {
    expect(parseSbxVersion("sbx version v0.55.0 4e3a1998da25c1634f14e4c6ddc6ccefc9904449 (build 46441190749.1)\n")).toBe("0.55.0");
    expect(parseSbxVersion("sbx version v0.56.0-rc.1 abc (build 1)")).toBe("0.56.0-rc.1");
    expect(parseSbxVersion("sbx version 0.54.1")).toBe("0.54.1");
    expect(parseSbxVersion("sbx version nightly-202612040312-829eaf8 829eaf8 (build 1)")).toBeNull();
    expect(parseSbxVersion("sbx version dev-0598a6b")).toBeNull();
    expect(parseSbxVersion("")).toBeNull();
  });

  it("compares X.Y.Z numerically", () => {
    expect(compareVersions("0.55.0", "0.54.1")).toBeGreaterThan(0);
    expect(compareVersions("0.9.0", "0.10.0")).toBeLessThan(0);
    expect(compareVersions("0.55.0-rc.1", "0.55.0")).toBe(0);
  });

  it("tells validated, unvalidated, unsupported and unknown apart", () => {
    expect(SBX_MINIMUM).toBe("0.55.0");
    expect(sbxVersionState(SBX_VALIDATED)).toBe("validated");
    expect(sbxVersionMessage(SBX_VALIDATED)).toBeNull();
    expect(sbxVersionState("0.56.0")).toBe("unvalidated");
    expect(sbxVersionMessage("0.56.0")).toBe("sbx 0.56.0 has not been validated with this release of the plugin (validated: 0.55.0).");
    // A pre-release of the minimum comes before it; one of a newer version is only not validated.
    expect(sbxVersionState("0.55.0-rc.1")).toBe("unsupported");
    expect(sbxVersionState("0.56.0-rc.1")).toBe("unvalidated");
    expect(sbxVersionState("0.54.1")).toBe("unsupported");
    expect(sbxVersionMessage("0.54.1")).toBe("This plugin needs sbx 0.55.0 or later; this host has 0.54.1. Update sbx.");
    expect(sbxVersionState(null)).toBe("unknown");
    expect(sbxVersionMessage(null)).toMatch(/Could not read sbx's version/);
  });

  it("reads sbx on every call and refuses only an older one", async () => {
    expect(await readSbxVersion(answering("sbx version v0.55.0 x (build 1)\n"))).toEqual({ version: "0.55.0", state: "validated" });
    expect(await readSbxVersion(answering("", 127))).toEqual({ version: null, state: "unknown" });
    await expect(requireSbxVersion(answering("sbx version v0.54.1 x\n"))).rejects.toThrow(/needs sbx 0\.55\.0/);
    await expect(requireSbxVersion(answering("sbx version v0.55.0-rc.1 x\n"))).rejects.toThrow(/needs sbx 0\.55\.0/);
    await expect(requireSbxVersion(answering("sbx version nightly-1 x\n"))).resolves.toBeUndefined();
    await expect(requireSbxVersion(answering("sbx version v0.56.0 x\n"))).resolves.toBeUndefined();
  });
});
