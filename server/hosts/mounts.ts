export interface InspectedMount {
  container_target: string;
  host_path: string;
  read_only: boolean;
}

export interface RequestedMount {
  /** Host path, canonical. */
  path: string;
  /** Path in the VM; null or omitted: the host path. */
  target?: string | null;
  readOnly: boolean;
}

export function inspectedMounts(inspectStdout: string): InspectedMount[] {
  const parsed = JSON.parse(inspectStdout) as unknown;
  const sandbox = (Array.isArray(parsed) ? parsed[0] : parsed) as { host_mounts?: unknown } | undefined;
  if (!sandbox || !Array.isArray(sandbox.host_mounts)) throw new Error("sbx inspect returned no host_mounts");
  return sandbox.host_mounts as InspectedMount[];
}

/**
 * Problems with what sbx actually mounted, from `sbx inspect --json`. sbx 0.54 can lose `:ro` and
 * mangle the target (a path ending in `.0`), so every requested mount must appear at its target
 * (its own path unless it asked for another) with the requested mode, each host path only at the
 * targets asked for it (one folder may be asked at several, as a sandbox's skills are), and no host
 * path may be writable unless requested writable, and no other folder may sit at a requested path
 * in the sandbox. sbx's own mounts (the clone's read-only source) pass as long as they are read-only.
 */
export function mountProblems(mounts: readonly InspectedMount[], requested: readonly RequestedMount[]): string[] {
  const problems: string[] = [];
  const targets = new Map<string, Set<string>>();
  for (const want of requested) {
    const at = targets.get(want.path) ?? new Set<string>();
    at.add(want.target ?? want.path);
    targets.set(want.path, at);
  }
  for (const want of requested) {
    const at = want.target ?? want.path;
    const asked = targets.get(want.path)!;
    const same = mounts.filter((mount) => mount.host_path === want.path);
    if (same.length === 0) {
      problems.push(`${want.path} is not mounted`);
      continue;
    }
    for (const mount of same) {
      if (!asked.has(mount.container_target)) problems.push(`${want.path} is mounted at ${mount.container_target}`);
      else if (mount.container_target === at && mount.read_only !== want.readOnly) {
        problems.push(`${want.path} is mounted ${mount.read_only ? "read-only" : "writable"}${at === want.path ? "" : ` at ${at}`}`);
      }
    }
    // Mounted elsewhere is said above; mounted only at its other requested targets, here.
    if (!same.some((mount) => mount.container_target === at) && same.every((mount) => asked.has(mount.container_target))) {
      problems.push(`${want.path} is not mounted at ${at}`);
    }
  }
  // Another folder at a requested path in the sandbox would show beside (or over) the one asked:
  // sbx's skills store ignoring `--skills off`, say.
  const at = new Map(requested.map((want) => [want.target ?? want.path, want.path]));
  for (const mount of mounts) {
    const asked = at.get(mount.container_target);
    if (asked !== undefined && asked !== mount.host_path) problems.push(`${mount.host_path} is mounted at ${mount.container_target}, where ${asked} was asked`);
  }
  const writable = new Set(requested.filter((want) => !want.readOnly).map((want) => want.path));
  for (const mount of mounts) {
    if (!mount.read_only && !writable.has(mount.host_path)) problems.push(`${mount.host_path} is mounted writable`);
  }
  return [...new Set(problems)];
}
