import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));

/** Paseo installs a plugin from npm with its dependencies: a local-path spec would not resolve there. */
describe("release manifest", () => {
  it("depends only on the UI kit, by a registry range", () => {
    const manifest = read("package.json") as { dependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(["@drungrin/paseo-ui-kit"]);
    for (const spec of Object.values(manifest.dependencies ?? {})) expect(spec).toMatch(/^[\^~]?\d+\.\d+\.\d+$/);
  });

  // A lockfile that links the kit to a local path, or records another range, cannot be reproduced by `npm ci` in a clone.
  it("the lockfile takes the kit from the registry, with the manifest's range", () => {
    const manifest = read("package.json") as { dependencies: Record<string, string> };
    const lock = read("package-lock.json") as { packages: Record<string, { dependencies?: Record<string, string>; link?: boolean; resolved?: string }> };
    expect(lock.packages[""]?.dependencies?.["@drungrin/paseo-ui-kit"]).toBe(manifest.dependencies["@drungrin/paseo-ui-kit"]);
    const kit = lock.packages["node_modules/@drungrin/paseo-ui-kit"];
    expect(kit?.link).toBeUndefined();
    expect(kit?.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
  });

  // The plugin listing shows the manifest's media from the installed package: each one must ship in it.
  it("ships every image the plugin manifest lists as media", () => {
    const { media } = read("paseo-plugin.json") as { media?: string[] };
    const { files } = read("package.json") as { files: string[] };
    expect(media?.length).toBeGreaterThan(0);
    for (const image of media ?? []) {
      expect(files, image).toContain(image);
      expect(existsSync(join(root, image)), image).toBe(true);
    }
  });
});
