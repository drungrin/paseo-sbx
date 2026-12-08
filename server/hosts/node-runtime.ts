import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { ImageDownload } from "../../shared/downloads";

/**
 * The Node.js that runs Paseo in every VM: an official build pinned here, downloaded once on this
 * host from nodejs.org and checked against its SHA-256 (from the release's SHASUMS256.txt) before it
 * is unpacked. Not this daemon's own node, which may need libraries the VM lacks (a distribution's
 * `libnode`, `libatomic`).
 */
export const NODE = {
  version: "24.23.0",
  builds: {
    x64: { file: "node-v24.23.0-linux-x64.tar.xz", sha256: "2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369" },
    arm64: { file: "node-v24.23.0-linux-arm64.tar.xz", sha256: "2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b" },
  },
} as const;

export interface NodeBuild {
  version: string;
  /** `linux-x64` or `linux-arm64`. */
  platform: string;
  url: string;
  sha256: string;
}

/** The pinned build for this host's architecture, which sbx's microVMs share. */
export function nodeBuild(arch: string = process.arch): NodeBuild {
  const build = (NODE.builds as Record<string, { file: string; sha256: string } | undefined>)[arch];
  if (!build) throw new Error(`sandbox hosts run Paseo on Node.js for linux-x64 or linux-arm64; this host is ${arch}`);
  return { version: NODE.version, platform: `linux-${arch}`, url: `https://nodejs.org/dist/v${NODE.version}/${build.file}`, sha256: build.sha256 };
}

/** The build as the download confirmation lists it; its `ref` names the archive and its hash. */
export function nodeDownload(build: NodeBuild): ImageDownload {
  return {
    ref: `${build.url}#sha256=${build.sha256}`,
    what: `Node.js ${build.version} (${build.platform}), which runs Paseo in each VM`,
    source: "nodejs.org",
    note: null,
  };
}

/** The VMs' Node.js: whether it is on this host, and getting it once the user agreed. */
export interface NodeRuntime {
  /** The pinned build for this host; throws on an architecture with none. */
  build(): NodeBuild;
  /** The unpacked `node` binary, or null when it was not downloaded yet. */
  cached(): string | null;
  /** Downloads, checks and unpacks it when it is not here; returns the binary. */
  ensure(): Promise<string>;
}

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> | null }>;

/** Unpacks `<archive>`'s `bin/node` and LICENSE into `into` (tar with xz, as on any Linux host). */
export type Unpacker = (archive: string, into: string, top: string) => Promise<void>;

const execFileAsync = promisify(execFile);

const tarUnpacker: Unpacker = async (archive, into, top) => {
  await execFileAsync("tar", ["-xJf", archive, "-C", into, "--strip-components=1", `${top}/bin/node`, `${top}/LICENSE`]);
};

/**
 * The pinned Node.js kept under `<root>/node/v<version>-<platform>/` (`bin/node`, LICENSE). Nothing
 * from it runs on this host. A download goes to a folder of its own and is renamed into place
 * once checked and unpacked, so a broken one never counts as cached.
 */
export function nodeRuntime(
  root: string,
  arch: string = process.arch,
  fetcher: Fetcher = fetch as unknown as Fetcher,
  unpack: Unpacker = tarUnpacker,
): NodeRuntime {
  const build = () => nodeBuild(arch);
  const binaryOf = (pinned: NodeBuild) => join(root, "node", `v${pinned.version}-${pinned.platform}`, "bin", "node");
  let downloading: Promise<string> | null = null;
  function cached(): string | null {
    let binary: string;
    try {
      binary = binaryOf(build());
    } catch {
      return null;
    }
    return existsSync(binary) ? binary : null;
  }
  async function download(): Promise<string> {
    const pinned = build();
    const binary = binaryOf(pinned);
    const dir = dirname(dirname(binary));
    mkdirSync(join(root, "node"), { recursive: true });
    const work = join(root, "node", `.download-${process.pid}-${Date.now()}`);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(join(work, "out"), { recursive: true });
    try {
      const response = await fetcher(pinned.url);
      if (!response.ok || !response.body) throw new Error(`downloading ${pinned.url}: HTTP ${response.status}`);
      const archive = join(work, "node.tar.xz");
      const hash = createHash("sha256");
      const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
      source.on("data", (chunk: Buffer) => hash.update(chunk));
      await pipeline(source, createWriteStream(archive));
      const got = hash.digest("hex");
      if (got !== pinned.sha256) throw new Error(`${pinned.url} does not match its pinned SHA-256 (got ${got}): nothing was unpacked`);
      await unpack(archive, join(work, "out"), pinned.url.split("/").at(-1)!.replace(/\.tar\.xz$/, ""));
      if (!existsSync(join(work, "out", "bin", "node"))) throw new Error(`${pinned.url} has no bin/node`);
      rmSync(dir, { recursive: true, force: true });
      renameSync(join(work, "out"), dir);
      return binary;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return {
    build,
    cached,
    ensure() {
      const here = cached();
      if (here) return Promise.resolve(here);
      if (downloading) return downloading;
      // Two creations at once download it once.
      downloading = download().finally(() => {
        downloading = null;
      });
      return downloading;
    },
  };
}
