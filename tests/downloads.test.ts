import { describe, expect, it } from "vitest";
import { CATALOG, catalogAgent, WORKLOAD } from "../shared/catalog";
import { isStored, neededImages, pendingDownloads, requireConfirmedDownloads, storedImages } from "../server/hosts/downloads";
import { KUBECTL } from "../server/hosts/kube-kit";
import type { SbxResult, SbxRunner } from "../server/hosts/sbx";

const ok = (stdout = ""): SbxResult => ({ code: 0, stdout, stderr: "" });
const claude = catalogAgent("claude")!;
const pi = catalogAgent("pi")!;

/** An image as `sbx df --json` (sbx 0.55) lists one pulled by digest. */
const listed = (ref: string) => ({ id: ref.slice(ref.indexOf("@") + 1), names: [ref.replace(/:[^/:@]+@/, "@")], size: 1 });
const df = (refs: string[]): SbxRunner => async (args) => (args[0] === "df" ? ok(JSON.stringify({ images: refs.map(listed), containers: [] })) : ok());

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
    expect(await pendingDownloads(df(everything), [claude, pi], false)).toEqual({ downloads: [], cacheError: null });
    const withoutPi = await pendingDownloads(df(everything.filter((ref) => ref !== pi.ref)), [claude, pi], true);
    expect(withoutPi.downloads.map((image) => [image.ref, image.note === null])).toEqual([
      [pi.ref, true],
      [KUBECTL.image, false],
    ]);
    const unreadable = await pendingDownloads(async () => ({ code: 1, stdout: "", stderr: "sandboxd is not running" }), [claude], false);
    expect(unreadable.downloads.map((image) => image.ref)).toEqual([WORKLOAD.ref, claude.ref]);
    expect(unreadable.cacheError).toMatch(/sandboxd is not running/);
  });

  it("refuses a VM that would download an image the request did not confirm, naming it and its source", async () => {
    const run = df([WORKLOAD.ref, claude.ref]);
    await expect(requireConfirmedDownloads(run, [claude], false, undefined, "Nothing was created")).resolves.toBeUndefined();
    await expect(requireConfirmedDownloads(run, [claude, pi], false, undefined, "Nothing was created")).rejects.toThrow(
      `Nothing was created: sbx would download images that were not confirmed (Pi ${pi.version} kit (the agent's CLI): ${pi.ref} from Docker Hub)`,
    );
    await expect(requireConfirmedDownloads(run, [claude, pi], false, [claude.ref], "Nothing was changed")).rejects.toThrow(/^Nothing was changed: .*pi-mixin/);
    await expect(requireConfirmedDownloads(run, [claude, pi], true, [pi.ref, KUBECTL.image], "Nothing was created")).resolves.toBeUndefined();
  });
});
