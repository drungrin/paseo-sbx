import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Paseo installs a plugin from npm with its dependencies: a local-path spec would not resolve there. */
describe("release manifest", () => {
  it("depends only on the UI kit, by a registry range", () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { dependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(["@drungrin/paseo-ui-kit"]);
    for (const spec of Object.values(manifest.dependencies ?? {})) expect(spec).toMatch(/^[\^~]?\d+\.\d+\.\d+$/);
  });
});
