import { describe, expect, it } from "vitest";
import { foldersBlocker, foldersRecreateInput, NO_CHANGE } from "../client/folders-apply";
import type { AgentCredentials } from "../client/agent-credentials";
import type { HostRecord } from "../shared/hosts";

type Rec = Parameters<typeof foldersRecreateInput>[0];

const credentials: AgentCredentials = {
  gateway: false,
  gatewayError: null,
  global: ["openai"],
  signIns: [],
  agents: [{ id: "codex", modes: [{ mode: "key", available: true, reason: null }, { mode: "endpoint", available: true, reason: null }], defaultMode: "key" }],
};

const entry = (patch: Partial<HostRecord["access"][number]> = {}): HostRecord["access"][number] => ({
  id: "codex",
  mode: "key",
  url: null,
  auth: null,
  apiType: null,
  model: null,
  token: null,
  placeholder: null,
  rule: null,
  derived: false,
  ...patch,
});

function record(patch: Partial<Rec> = {}): Rec {
  return {
    name: "h1",
    state: "active",
    recreating: false,
    workload: "docker.io/sbx/shell:1.1.0",
    mix: [{ id: "codex", ref: "r", version: "1" }],
    access: [entry()],
    kubeAccess: null,
    mounts: [{ path: "/work/libs", target: null, readOnly: true }],
    ...patch,
  } as Rec;
}

const ok = { credentials, kubernetes: { available: true, ready: true } };
const row = (path: string, target = "", readOnly = false) => ({ path, target, readOnly });

describe("foldersBlocker", () => {
  it("has nothing to apply while the rows are the recorded folders", () => {
    expect(foldersBlocker(record(), [row("/work/libs", "", true)], ok)).toBe(NO_CHANGE);
  });

  it("allows a change, a removal of every folder included", () => {
    expect(foldersBlocker(record(), [row("/work/libs", "/libs", true)], ok)).toBeNull();
    expect(foldersBlocker(record(), [], ok)).toBeNull();
  });

  it("checks the rows first", () => {
    expect(foldersBlocker(record(), [row("relative")], ok)).toBe("Check the additional folders.");
    expect(foldersBlocker(record(), [row("/a", "/x"), row("/b", "/x")], ok)).toBe("Check the additional folders.");
  });

  it("refuses a host being made or a failed one no Recreate left", () => {
    expect(foldersBlocker(record({ state: "provisioning" }), [], ok)).toMatch(/no longer ready/);
    expect(foldersBlocker(record({ state: "failed", recreating: false }), [], ok)).toMatch(/no longer ready/);
    expect(foldersBlocker(record({ state: "failed", recreating: true }), [], ok)).toBeNull();
  });

  it("leaves a recorded endpoint's token to the server (the plugin's copy)", () => {
    const https = record({ access: [entry({ mode: "endpoint", url: "https://llm.example.com/v1", token: "sbx" })] });
    expect(foldersBlocker(https, [], ok)).toBeNull();
  });

  it("waits for the instance's credentials, without which the recorded access cannot be sent", () => {
    expect(foldersBlocker(record(), [], { ...ok, credentials: undefined })).toMatch(/credentials to load/);
    expect(foldersBlocker(record(), [], { ...ok, credentials: "failed" })).toBeNull();
  });

  it("sends the user to Agents for agents whose credentials collide", () => {
    const mixed = record({ mix: [{ id: "claude", ref: "r", version: "1" }, { id: "pi", ref: "r", version: "1" }] as Rec["mix"], access: [] });
    expect(foldersBlocker(mixed, [], ok)).toMatch(/Recreate under the Agents tab/);
  });

  it("sends the user to Agents for an access the instance no longer offers", () => {
    const gone: AgentCredentials = { ...credentials, agents: [{ id: "codex", modes: [{ mode: "key", available: false, reason: "no key" }], defaultMode: null }] };
    expect(foldersBlocker(record(), [], { ...ok, credentials: gone })).toMatch(/Agents tab/);
  });

  it("never drops a Kubernetes context silently", () => {
    const kube = record({ kubeAccess: { context: "dev", file: "/k" } as HostRecord["kubeAccess"] });
    expect(foldersBlocker(kube, [], { credentials, kubernetes: { available: false, ready: true } })).toMatch(/Kubernetes is disabled/);
    expect(foldersBlocker(kube, [], { credentials, kubernetes: { available: true, ready: false } })).toMatch(/Kubernetes selection/);
    expect(foldersBlocker(kube, [], { credentials, kubernetes: { available: true, ready: false, stuck: true } })).toMatch(/cannot be kept as it is/);
    // The plugin's settings still loading: Kubernetes reads as unavailable, which is not "disabled".
    expect(foldersBlocker(kube, [], { credentials, kubernetes: { available: false, ready: false } })).toMatch(/settings and the sandbox's Kubernetes selection to load/);
  });

  it("does not wait on Kubernetes for a host without a context", () => {
    expect(foldersBlocker(record(), [], { credentials, kubernetes: { available: false, ready: true } })).toBeNull();
  });
});

describe("foldersRecreateInput", () => {
  it("is null without a change", () => {
    expect(foldersRecreateInput(record(), [row("/work/libs", "", true)], credentials, null)).toBeNull();
  });

  it("keeps the recorded agents, their access and the Kubernetes grant, and sends only the new folders", () => {
    const grant = { context: "dev", file: "/k", ticket: "t", keep: true };
    const input = foldersRecreateInput(record(), [row("/work/libs", "/libs", true), row("/work/api")], credentials, grant);
    expect(input).toEqual({
      name: "h1",
      agents: ["codex"],
      kubeAccess: grant,
      access: { codex: { mode: "key" } },
      mounts: [{ path: "/work/libs", target: "/libs", readOnly: true }, { path: "/work/api" }],
    });
  });

  it("keeps a recorded endpoint without a token, for the server to take from its copy", () => {
    const https = record({ access: [entry({ mode: "endpoint", url: "https://llm.example.com/v1", token: "sbx" })] });
    const input = foldersRecreateInput(https, [], credentials, null);
    expect(input?.access?.codex).toMatchObject({ mode: "endpoint", url: "https://llm.example.com/v1" });
    expect(JSON.stringify(input)).not.toMatch(/"token"/);
    expect(input?.mounts).toEqual([]);
  });

  it("starts an old-base host as Claude", () => {
    const old = record({ workload: null, mix: [], access: [] });
    expect(foldersRecreateInput(old, [], credentials, null)?.agents).toEqual(["claude"]);
  });
});
