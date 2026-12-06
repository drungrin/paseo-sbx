import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/**
 * Paseo's `Icon` looks a name up among lucide's exports, which are PascalCase (`Settings`), and
 * draws nothing for any other name. Every literal icon name in the client must be one of those.
 */
describe("icon names", () => {
  it("are lucide export names (PascalCase)", () => {
    const root = join(__dirname, "..");
    const files = [...sourceFiles(join(root, "client")), join(root, "index.client.tsx")];
    const wrong: string[] = [];
    for (const file of files) {
      for (const match of readFileSync(file, "utf8").matchAll(/\bicon(?:=|:\s*)"([^"]+)"|<Icon\s+name="([^"]+)"/g)) {
        const name = match[1] ?? match[2]!;
        if (!/^[A-Z][A-Za-z0-9]*$/.test(name)) wrong.push(`${file}: ${name}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
