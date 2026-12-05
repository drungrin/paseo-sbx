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
 * (its own path unless it asked for another) with the requested mode, and no host path may be
 * writable unless requested writable. sbx's own mounts (its skills store, the clone's read-only
 * source) pass as long as they are read-only.
 */
export function mountProblems(mounts: readonly InspectedMount[], requested: readonly RequestedMount[]): string[] {
  const problems: string[] = [];
  for (const want of requested) {
    const found = mounts.filter((mount) => mount.host_path === want.path);
    if (found.length === 0) {
      problems.push(`${want.path} is not mounted`);
      continue;
    }
    for (const mount of found) {
      const target = want.target ?? want.path;
      if (mount.container_target !== target) problems.push(`${want.path} is mounted at ${mount.container_target}`);
      if (mount.read_only !== want.readOnly) {
        problems.push(`${want.path} is mounted ${mount.read_only ? "read-only" : "writable"}`);
      }
    }
  }
  const writable = new Set(requested.filter((want) => !want.readOnly).map((want) => want.path));
  for (const mount of mounts) {
    if (!mount.read_only && !writable.has(mount.host_path)) problems.push(`${mount.host_path} is mounted writable`);
  }
  return [...new Set(problems)];
}
