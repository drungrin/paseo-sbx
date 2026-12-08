import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NODE, nodeBuild, nodeRuntime, type Fetcher, type NodeBuilds, type Unpacker } from "../server/hosts/node-runtime";

describe("the VMs' Node.js", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "paseo-sbx-node-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  /** The pinned x64 file, with the hash of `data` in place of nodejs.org's. */
  const pinning = (data: string | Buffer): NodeBuilds => ({ x64: { file: NODE.builds.x64.file, sha256: sha(data) } });
  const stream = (data: string | Buffer) => Readable.toWeb(Readable.from([Buffer.from(data)])) as ReadableStream<Uint8Array>;

  /** nodejs.org serving `body` for any URL, counting the requests. */
  function serving(body: string | Buffer) {
    const requests: string[] = [];
    const fetcher: Fetcher = async (url) => {
      requests.push(url);
      return { ok: true, status: 200, body: stream(body) };
    };
    return { fetcher, requests };
  }

  /** Writes what tar would unpack from the archive: `bin/node` and LICENSE, here the archive's text. */
  const unpack: Unpacker = async (archive, into) => {
    mkdirSync(join(into, "bin"), { recursive: true });
    writeFileSync(join(into, "bin", "node"), readFileSync(archive, "utf8"));
    writeFileSync(join(into, "LICENSE"), "MIT");
  };

  it("pins an official build per architecture and refuses one with none", () => {
    expect(nodeBuild("x64")).toEqual({
      version: NODE.version,
      platform: "linux-x64",
      url: `https://nodejs.org/dist/v${NODE.version}/node-v${NODE.version}-linux-x64.tar.gz`,
      sha256: NODE.builds.x64.sha256,
    });
    expect(nodeBuild("arm64").url).toMatch(/node-v24\.23\.0-linux-arm64\.tar\.gz$/);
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
    const runtime = nodeRuntime(root, "x64", fetcher, unpack, pinning(body));
    const [first, second] = await Promise.all([runtime.ensure(), runtime.ensure()]);
    expect(first).toBe(join(root, "node", `v${NODE.version}-linux-x64`, "bin", "node"));
    expect(second).toBe(first);
    expect(requests).toEqual([`https://nodejs.org/dist/v${NODE.version}/node-v${NODE.version}-linux-x64.tar.gz`]);
    expect(readFileSync(first, "utf8")).toBe(body);
    expect(existsSync(join(root, "node", `v${NODE.version}-linux-x64`, "LICENSE"))).toBe(true);
    expect(readdirSync(join(root, "node"))).toEqual([`v${NODE.version}-linux-x64`]);
    expect(runtime.cached()).toBe(first);
    await runtime.ensure();
    expect(requests).toHaveLength(1);
  });

  it("removes what a download cut short by an earlier process left", async () => {
    const body = "the node archive";
    mkdirSync(join(root, "node", ".download-1-1"), { recursive: true });
    writeFileSync(join(root, "node", ".download-1-1", "node.tar.gz"), "half");
    await nodeRuntime(root, "x64", serving(body).fetcher, unpack, pinning(body)).ensure();
    expect(readdirSync(join(root, "node"))).toEqual([`v${NODE.version}-linux-x64`]);
  });

  it("reports a failed request with its URL and why, and keeps nothing", async () => {
    const refused = nodeRuntime(root, "x64", async () => ({ ok: false, status: 404, body: null }), unpack);
    await expect(refused.ensure()).rejects.toThrow(/^downloading https:\/\/nodejs\.org\/.*: HTTP 404$/);
    const offline = nodeRuntime(root, "x64", async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: new Error("getaddrinfo ENOTFOUND nodejs.org") });
    }, unpack);
    await expect(offline.ensure()).rejects.toThrow(/^downloading https:\/\/nodejs\.org\/dist\/v24\.23\.0\/.*\.tar\.gz: getaddrinfo ENOTFOUND nodejs\.org$/);
    expect(offline.cached()).toBeNull();
  });

  it("unpacks only bin/node and LICENSE from an archive laid out as nodejs.org's, with tar", async () => {
    const top = `node-v${NODE.version}-linux-x64`;
    mkdirSync(join(root, "src", top, "bin"), { recursive: true });
    mkdirSync(join(root, "src", top, "include"), { recursive: true });
    writeFileSync(join(root, "src", top, "bin", "node"), "real node", { mode: 0o755 });
    writeFileSync(join(root, "src", top, "bin", "npm"), "npm");
    writeFileSync(join(root, "src", top, "include", "node.h"), "");
    writeFileSync(join(root, "src", top, "LICENSE"), "MIT");
    execFileSync("tar", ["-czf", join(root, "node.tar.gz"), "-C", join(root, "src"), top]);
    const archive = readFileSync(join(root, "node.tar.gz"));
    const node = await nodeRuntime(join(root, "state"), "x64", serving(archive).fetcher, undefined, pinning(archive)).ensure();
    expect(readFileSync(node, "utf8")).toBe("real node");
    expect(readdirSync(join(root, "state", "node", `v${NODE.version}-linux-x64`)).sort()).toEqual(["LICENSE", "bin"]);
    expect(readdirSync(join(root, "state", "node", `v${NODE.version}-linux-x64`, "bin"))).toEqual(["node"]);
  });
});
