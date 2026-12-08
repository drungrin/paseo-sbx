import { describe, expect, it } from "vitest";
import { CATALOG, catalogAgent, WORKLOAD } from "../shared/catalog";
import { isStored, neededImages, pendingDownloads, requireConfirmedDownloads, storedImages } from "../server/hosts/downloads";
import { KUBECTL } from "../server/hosts/kube-kit";
import { nodeBuild, nodeDownload, type NodeRuntime } from "../server/hosts/node-runtime";
import type { SbxResult, SbxRunner } from "../server/hosts/sbx";

const ok = (stdout = ""): SbxResult => ({ code: 0, stdout, stderr: "" });
const claude = catalogAgent("claude")!;
const pi = catalogAgent("pi")!;
/** The VMs' Node.js, on this host (`here`) or not. */
const node = (here = true): NodeRuntime => ({ build: () => nodeBuild("x64"), cached: () => (here ? "/pinned/bin/node" : null), ensure: async () => "/pinned/bin/node" });
const N = node();

/** An image as `sbx df --json` (sbx 0.55) lists one pulled by digest. */
const listed = (ref: string) => ({ id: ref.slice(ref.indexOf("@") + 1), names: [ref.replace(/:[^/:@]+@/, "@")], size: 1 });
const df = (refs: string[]): SbxRunner => async (args) => (args[0] === "df" ? ok(JSON.stringify({ images: refs.map(listed), containers: [] })) : ok());

/** `sbx df --json` as sbx 0.55.0 printed it (isolation instance, 2026-12-07), cut to two images: the format the gate relies on. */
const SBX_055_DF = `{
  "containers": [],
  "images": [
    {
      "containers": 0,
      "created_at": "2026-12-07T18:36:10.801877669Z",
      "id": "sha256:3e9ed180c84cd199bc7c80d0351a27cc9ef4d249fee63bb017c21fba7ababf1a",
      "names": [
        "docker.io/library/sandbox-kit-assembled:474f5996f2035fd9-kit-0",
        "docker.io/library/sandbox-kit-assembled:474f5996f2035fd9-template",
        "docker.io/library/sandbox-kit-assembled:5942a4682fdd296a-kit-0",
        "docker.io/library/sandbox-kit-assembled:5942a4682fdd296a-template",
        "docker.io/library/sandbox-kit-assembled:81c18464bf21dcf1-kit-0",
        "docker.io/library/sandbox-kit-assembled:81c18464bf21dcf1-template",
        "docker.io/library/sandbox-kit-assembled:84496d7886af0110-kit-0",
        "docker.io/library/sandbox-kit-assembled:84496d7886af0110-template",
        "docker.io/sbx/shell@sha256:3e9ed180c84cd199bc7c80d0351a27cc9ef4d249fee63bb017c21fba7ababf1a"
      ],
      "shared_size": 1022747295,
      "size": 1022782090,
      "unique_size": 34795
    },
    {
      "containers": 0,
      "created_at": "2026-12-07T18:36:10.803599246Z",
      "id": "sha256:45088c9ee84beb55f607a942521e19e8bc236048fa9323910e29e474e3ccba52",
      "names": [
        "docker.io/library/sandbox-kit-assembled:474f5996f2035fd9-kit-1",
        "docker.io/library/sandbox-kit-assembled:5942a4682fdd296a-kit-1",
        "docker.io/library/sandbox-kit-assembled:81c18464bf21dcf1-kit-1",
        "docker.io/sbx/codex-mixin@sha256:45088c9ee84beb55f607a942521e19e8bc236048fa9323910e29e474e3ccba52"
      ],
      "shared_size": 161719226,
      "size": 161753348,
      "unique_size": 34122
    }
  ],
  "summaries": [
    {
      "active": 0,
      "reclaimable": 8934775947,
      "size": 8934775947,
      "total_count": 16,
      "type": "Images"
    }
  ],
  "volumes": []
}`;

describe("image downloads", () => {
  it("needs the workload and each agent's kit, and the kubectl kit only with Kubernetes", () => {
    expect(neededImages([claude, pi], false).map((image) => image.ref)).toEqual([WORKLOAD.ref, claude.ref, pi.ref]);
    const kube = neededImages([claude], true);
    expect(kube.map((image) => image.ref)).toEqual([WORKLOAD.ref, claude.ref, KUBECTL.image]);
    expect(kube.map((image) => image.source)).toEqual(["Docker Hub", "Docker Hub", "registry.k8s.io"]);
    expect(kube[1].what).toBe(`Claude Code ${claude.version} kit (the agent's CLI)`);
  });

  it("finds a pinned image in the store by its repository and digest, never by its tag alone", () => {
    const stored = new Set([`docker.io/sbx/claude-mixin@${claude.ref.split("@")[1]}`, "docker.io/sbx/pi-mixin:1.8.0"]);
    expect(isStored(claude.ref, stored)).toBe(true);
    expect(isStored(pi.ref, stored)).toBe(false);
    expect(isStored("docker.io/sbx/pi-mixin:1.8.0", stored)).toBe(false);
  });

  it("reads the store from sbx df, and refuses output that is not its JSON", async () => {
    expect(await storedImages(df([claude.ref]))).toEqual(new Set([listed(claude.ref).id, ...listed(claude.ref).names]));
    await expect(storedImages(async () => ok("TYPE TOTAL"))).rejects.toThrow(/did not print JSON/);
    await expect(storedImages(async () => ok("{}"))).rejects.toThrow(/no images field/);
  });

  it("lists what is not stored, the kubectl kit always, and everything when the store cannot be read", async () => {
    const everything = [WORKLOAD.ref, ...CATALOG.map((agent) => agent.ref)];
    expect(await pendingDownloads(df(everything), N, [claude, pi], false)).toEqual({ downloads: [], cacheError: null });
    const withoutPi = await pendingDownloads(df(everything.filter((ref) => ref !== pi.ref)), N, [claude, pi], true);
    expect(withoutPi.downloads.map((image) => [image.ref, image.note === null])).toEqual([
      [pi.ref, true],
      [KUBECTL.image, false],
    ]);
    const unreadable = await pendingDownloads(async () => ({ code: 1, stdout: "", stderr: "sandboxd is not running" }), N, [claude], false);
    expect(unreadable.downloads.map((image) => image.ref)).toEqual([WORKLOAD.ref, claude.ref]);
    expect(unreadable.cacheError).toMatch(/sandboxd is not running/);
  });

  it("reads sbx 0.55's own df output: its shell and Codex kit are stored, Pi's is not", async () => {
    const run: SbxRunner = async () => ok(SBX_055_DF);
    expect(await pendingDownloads(run, N, [catalogAgent("codex")!], false)).toEqual({ downloads: [], cacheError: null });
    expect((await pendingDownloads(run, N, [catalogAgent("codex")!, pi], false)).downloads.map((image) => image.ref)).toEqual([pi.ref]);
  });

  it("refuses a VM that would download an image the request did not confirm, naming it and its source", async () => {
    const run = df([WORKLOAD.ref, claude.ref]);
    await expect(requireConfirmedDownloads(run, N, [claude], false, undefined, "Nothing was created")).resolves.toBeUndefined();
    await expect(requireConfirmedDownloads(run, N, [claude, pi], false, undefined, "Nothing was created")).rejects.toThrow(
      `Nothing was created: it would download what was not confirmed (Pi ${pi.version} kit (the agent's CLI): ${pi.ref} from Docker Hub)`,
    );
    await expect(requireConfirmedDownloads(run, N, [claude, pi], false, [claude.ref], "Nothing was changed")).rejects.toThrow(/^Nothing was changed: .*pi-mixin/);
    await expect(requireConfirmedDownloads(run, N, [claude, pi], true, [pi.ref, KUBECTL.image], "Nothing was created")).resolves.toBeUndefined();
    // A store the server cannot read: refused, saying why every image counts.
    const unreadable: SbxRunner = async () => ({ code: 1, stdout: "", stderr: "sandboxd is not running" });
    await expect(requireConfirmedDownloads(unreadable, N, [claude], false, undefined, "Nothing was created")).rejects.toThrow(
      /The image store could not be read \(sbx df failed .*sandboxd is not running\), so every image counts as a download/,
    );
  });

  it("lists the VMs' Node.js first while it is not on this host, and refuses it unconfirmed", async () => {
    const run = df([WORKLOAD.ref, claude.ref]);
    const pinned = nodeDownload(nodeBuild("x64"));
    expect(pinned).toEqual({
      ref: "https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-x64.tar.gz#sha256=87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a",
      what: "Node.js 24.23.0 (linux-x64), which runs Paseo in each VM",
      source: "nodejs.org",
      note: null,
    });
    expect((await pendingDownloads(run, node(false), [claude, pi], false)).downloads.map((image) => image.ref)).toEqual([pinned.ref, pi.ref]);
    expect((await pendingDownloads(run, node(true), [claude], false)).downloads).toEqual([]);
    await expect(requireConfirmedDownloads(run, node(false), [claude], false, undefined, "Nothing was created")).rejects.toThrow(
      /^Nothing was created: it would download what was not confirmed \(Node\.js 24\.23\.0 \(linux-x64\), which runs Paseo in each VM: https:\/\/nodejs\.org\/.* from nodejs\.org\)/,
    );
    await expect(requireConfirmedDownloads(run, node(false), [claude], false, [pinned.ref], "Nothing was created")).resolves.toBeUndefined();
  });

  it("refuses an architecture with no pinned Node.js when the confirmation asks", async () => {
    const odd: NodeRuntime = { build: () => nodeBuild("s390x"), cached: () => null, ensure: async () => "" };
    await expect(pendingDownloads(df([]), odd, [claude], false)).rejects.toThrow(/linux-x64 or linux-arm64; this host is s390x/);
  });
});
