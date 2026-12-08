import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NODE, nodeBuild, nodeRuntime, type Fetcher, type Unpacker } from "../server/hosts/node-runtime";

describe("the VMs' Node.js", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "paseo-sbx-node-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** nodejs.org serving `body` for any URL, counting the requests. */
  function serving(body: string) {
    const requests: string[] = [];
    const fetcher: Fetcher = async (url) => {
      requests.push(url);
      return { ok: true, status: 200, body: new Blob([body]).stream() };
    };
    return { fetcher, requests };
  }

  /** Writes what tar would unpack from the archive: `bin/node` and LICENSE, here the archive's text. */
  const unpack: Unpacker = async (archive, into) => {
    mkdirSync(join(into, "bin"), { recursive: true });
    writeFileSync(join(into, "bin", "node"), readFileSync(archive, "utf8"));
    writeFileSync(join(into, "LICENSE"), "MIT");
  };

  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  it("pins an official build per architecture and refuses one with none", () => {
    expect(nodeBuild("x64")).toEqual({
      version: NODE.version,
      platform: "linux-x64",
      url: `https://nodejs.org/dist/v${NODE.version}/node-v${NODE.version}-linux-x64.tar.xz`,
      sha256: NODE.builds.x64.sha256,
    });
    expect(nodeBuild("arm64").url).toMatch(/node-v24\.23\.0-linux-arm64\.tar\.xz$/);
    expect(() => nodeBuild("s390x")).toThrow(/linux-x64 or linux-arm64; this host is s390x/);
    expect(nodeRuntime(root, "s390x").cached()).toBeNull();
  });

  it("refuses a download that does not match its pinned SHA-256 and keeps nothing of it", async () => {
    const { fetcher } = serving("not the archive");
    const runtime = nodeRuntime(root, "x64", fetcher, unpack);
    await expect(runtime.ensure()).rejects.toThrow(/does not match its pinned SHA-256 .*nothing was unpacked/);
    expect(runtime.cached()).toBeNull();
    expect(readdirSync(join(root, "node"))).toEqual([]);
  });

  it("downloads, checks and unpacks it once, then finds it cached", async () => {
    const body = "the node archive";
    const { fetcher, requests } = serving(body);
    // The pin is the real one: give the fake archive its hash.
    const runtime = nodeRuntime(root, "x64", fetcher, unpack);
    const pinned = NODE.builds.x64 as { file: string; sha256: string };
    const real = pinned.sha256;
    (pinned as { sha256: string }).sha256 = sha(body);
    try {
      const [first, second] = await Promise.all([runtime.ensure(), runtime.ensure()]);
      expect(first).toBe(join(root, "node", `v${NODE.version}-linux-x64`, "bin", "node"));
      expect(second).toBe(first);
      expect(requests).toEqual([`https://nodejs.org/dist/v${NODE.version}/node-v${NODE.version}-linux-x64.tar.xz`]);
      expect(readFileSync(first, "utf8")).toBe(body);
      expect(existsSync(join(root, "node", `v${NODE.version}-linux-x64`, "LICENSE"))).toBe(true);
      expect(readdirSync(join(root, "node"))).toEqual([`v${NODE.version}-linux-x64`]);
      expect(runtime.cached()).toBe(first);
      await runtime.ensure();
      expect(requests).toHaveLength(1);
    } finally {
      (pinned as { sha256: string }).sha256 = real;
    }
  });

  it("reports a failed request and keeps nothing", async () => {
    const runtime = nodeRuntime(root, "x64", async () => ({ ok: false, status: 404, body: null }), unpack);
    await expect(runtime.ensure()).rejects.toThrow(/HTTP 404/);
    expect(runtime.cached()).toBeNull();
  });

  it("unpacks only bin/node and LICENSE from an archive laid out as nodejs.org's, with tar", async () => {
    const top = `node-v${NODE.version}-linux-x64`;
    mkdirSync(join(root, "src", top, "bin"), { recursive: true });
    mkdirSync(join(root, "src", top, "include"), { recursive: true });
    writeFileSync(join(root, "src", top, "bin", "node"), "real node", { mode: 0o755 });
    writeFileSync(join(root, "src", top, "bin", "npm"), "npm");
    writeFileSync(join(root, "src", top, "include", "node.h"), "");
    writeFileSync(join(root, "src", top, "LICENSE"), "MIT");
    execFileSync("tar", ["-cJf", join(root, "node.tar.xz"), "-C", join(root, "src"), top]);
    const archive = readFileSync(join(root, "node.tar.xz"));
    const fetcher: Fetcher = async () => ({ ok: true, status: 200, body: Readable.toWeb(Readable.from([archive])) as ReadableStream<Uint8Array> });
    const pinned = NODE.builds.x64 as { sha256: string };
    const real = pinned.sha256;
    pinned.sha256 = createHash("sha256").update(archive).digest("hex");
    try {
      const node = await nodeRuntime(join(root, "state"), "x64", fetcher).ensure();
      expect(readFileSync(node, "utf8")).toBe("real node");
      expect(readdirSync(join(root, "state", "node", `v${NODE.version}-linux-x64`)).sort()).toEqual(["LICENSE", "bin"]);
      expect(readdirSync(join(root, "state", "node", `v${NODE.version}-linux-x64`, "bin"))).toEqual(["node"]);
    } finally {
      pinned.sha256 = real;
    }
  });
});
