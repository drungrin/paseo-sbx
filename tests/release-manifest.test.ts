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

  // The directory requires a published lock of the runtime tree (paseo.sh/docs/plugins/publishing):
  // npm installs a package's own `npm-shrinkwrap.json`, never its `package-lock.json`.
  it("ships an npm-shrinkwrap.json, the only lockfile, matching the manifest", () => {
    const manifest = read("package.json") as { version: string; files: string[] };
    const lock = read("npm-shrinkwrap.json") as { version: string; packages: Record<string, { version?: string }> };
    expect(existsSync(join(root, "package-lock.json"))).toBe(false);
    expect(manifest.files).toContain("npm-shrinkwrap.json");
    expect(lock.version).toBe(manifest.version);
    expect(lock.packages[""]?.version).toBe(manifest.version);
  });

  // A lock that links the kit (or its theme) to a local path, or records another range, cannot be reproduced by an install from npm.
  it("the shrinkwrap takes the kit and its theme from the registry, with integrity and the manifest's range", () => {
    const manifest = read("package.json") as { dependencies: Record<string, string> };
    const lock = read("npm-shrinkwrap.json") as {
      packages: Record<string, { dependencies?: Record<string, string>; link?: boolean; resolved?: string; integrity?: string; dev?: boolean }>;
    };
    expect(lock.packages[""]?.dependencies?.["@drungrin/paseo-ui-kit"]).toBe(manifest.dependencies["@drungrin/paseo-ui-kit"]);
    for (const name of ["@drungrin/paseo-ui-kit", "@drungrin/paseo-theme-parchment"]) {
      const entry = lock.packages[`node_modules/${name}`];
      expect(entry?.link, name).toBeUndefined();
      expect(entry?.dev, name).toBeUndefined();
      expect(entry?.resolved?.startsWith(`https://registry.npmjs.org/${name}/-/`), `${name}: ${entry?.resolved}`).toBe(true);
      expect(entry?.integrity, name).toMatch(/^sha512-/);
    }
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
