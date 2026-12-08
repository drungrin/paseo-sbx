import { describe, expect, it } from "vitest";
import * as downloads from "../shared/downloads";
import * as hosts from "../shared/hosts";
import * as operations from "../shared/operations";
import * as projects from "../shared/projects";

describe("RPC contracts", () => {
  it("are named the way the daemon accepts", () => {
    // defineRpc throws at import for a name the daemon refuses, which fails the plugin's load.
    const names = [hosts, operations, downloads, projects].flatMap((module) =>
      Object.values(module).flatMap((value) => {
        const contract = value as { name?: unknown; input?: unknown } | null;
        return contract && typeof contract === "object" && contract.input && typeof contract.name === "string" ? [contract.name] : [];
      }),
    );
    expect(names.length).toBeGreaterThan(20);
    for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9._-]*$/);
    expect(new Set(names).size).toBe(names.length);
  });
});
