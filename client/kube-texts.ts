import type { KubeContextView } from "../shared/hosts";

/** What the Kubernetes screens say a sandbox needs, and what it cannot do. */
export const KUBE_REQUIREMENTS = [
  "kubectl in the VM signs in with a placeholder in its kubeconfig's as: field, which the sandbox's proxy swaps for the front's token. A client that ignores as: (some SDKs, tools that build their own credentials) cannot sign in.",
  "The kubectl kit gives the VM kubectl 1.36. Another kubectl needs 1.30 or newer for exec and attach; port-forward needs kubectl and the cluster at 1.31 or newer. These go over WebSocket: SPDY does not pass the sandbox's proxy.",
  "Agents cannot impersonate: kubectl --as replaces the placeholder, so the front refuses the request (401), and --as-group or other Impersonate-* headers are dropped.",
  "A context that signs in with a command (an exec plugin: EKS, GKE, kubelogin...) or OIDC has it run on this host, without a terminal, when needed: sign in on this host first if it asks.",
] as const;

/** What crosses into a sandbox given a context. */
export const KUBE_CROSSES =
  "What a sandbox gets: the power of each chosen context's identity over its cluster's API, for as long as the sandbox exists, and a placeholder that is useless outside this sandbox's proxy. Never a key, token or certificate.";

export function adminWarning(names: readonly string[], unknown: readonly string[] = []): string | null {
  const lines: string[] = [];
  if (names.length > 0) {
    const which = names.length === 1 ? `${names[0]} is an admin` : `${names.join(", ")} are admins`;
    lines.push(`${which} (allowed to do anything in the cluster): a sandbox given ${names.length === 1 ? "it" : "them"} can do anything too. Prefer a context whose identity can do only what the agents need.`);
  }
  if (unknown.length > 0) lines.push(`Could not ask whether ${unknown.join(", ")} ${unknown.length === 1 ? "is an admin" : "are admins"}: treat ${unknown.length === 1 ? "it" : "them"} as one.`);
  return lines.length > 0 ? lines.join(" ") : null;
}

/** The chosen contexts that are admins, and those whose answer could not be had. */
export function adminsOf(chosen: readonly string[], listed: readonly KubeContextView[]): { admins: string[]; unknown: string[] } {
  const of = (name: string) => listed.find((context) => context.name === name);
  return {
    admins: chosen.filter((name) => of(name)?.admin === true),
    unknown: chosen.filter((name) => {
      const context = of(name);
      return context !== undefined && context.admin === null && context.adminError !== null;
    }),
  };
}

const AUTH_LABEL: Record<KubeContextView["auth"], string> = {
  "client-certificate": "client certificate",
  token: "token",
  "token-file": "token file",
  basic: "password",
  exec: "a command (exec plugin)",
  "auth-provider": "an auth provider",
  none: "no credential",
};

/** A context in one line: its server, how it signs in, and whether it is an admin. */
export function contextLine(context: KubeContextView): string {
  return [
    context.server ?? "no server",
    `signs in with ${AUTH_LABEL[context.auth]}`,
    context.namespace ? `namespace ${context.namespace}` : null,
    context.admin === true ? "admin" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Why the admin question has no answer, or the context cannot be used; null when neither. */
export function contextProblem(context: KubeContextView): string | null {
  if (context.unsupported) return `Cannot be used: ${context.unsupported}`;
  return context.adminError;
}

export const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
