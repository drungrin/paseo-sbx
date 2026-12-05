/**
 * The sbx (and Paseo) versions this release of the plugin was validated with. sbx changes how it
 * handles credentials between releases (0.55 substitutes them only over HTTPS), so a version the
 * release was not checked with is called out, and one older than the minimum is refused.
 */
export const SBX_VALIDATED = "0.55.0";
/** The plugin relies on 0.55 behaviour: `(oauth configured)` in `secret ls`, HTTPS-only substitution. */
export const SBX_MINIMUM = "0.55.0";
export const PASEO_VALIDATED = "0.19.0";

/**
 * `validated`: the version this release was checked with. `unvalidated`: at least the minimum, but
 * another version (newer, or a pre-release of a newer one). `unsupported`: older than the minimum,
 * a pre-release of the minimum included. `unknown`: sbx's
 * version could not be read (a dev or nightly build, or sbx failed).
 */
export type SbxVersionState = "validated" | "unvalidated" | "unsupported" | "unknown";

const VERSION = /\bv?(\d+)\.(\d+)\.(\d+)((?:-[0-9A-Za-z.-]+)?)/;

/** The `X.Y.Z` (with a pre-release suffix, if any) that `sbx version` prints, or null. */
export function parseSbxVersion(output: string): string | null {
  const match = VERSION.exec(output);
  return match ? `${match[1]}.${match[2]}.${match[3]}${match[4]}` : null;
}

function core(version: string): number[] {
  return version.split("-")[0]!.split(".").map(Number);
}

/** Compares the `X.Y.Z` parts only. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [core(a), core(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

export function sbxVersionState(version: string | null): SbxVersionState {
  if (version === null) return "unknown";
  const toMinimum = compareVersions(version, SBX_MINIMUM);
  // A pre-release of the minimum comes before it.
  if (toMinimum < 0 || (toMinimum === 0 && version.includes("-"))) return "unsupported";
  return version === SBX_VALIDATED ? "validated" : "unvalidated";
}

/** What to tell about the version; null when it is the validated one. */
export function sbxVersionMessage(version: string | null): string | null {
  switch (sbxVersionState(version)) {
    case "validated":
      return null;
    case "unsupported":
      return `This plugin needs sbx ${SBX_MINIMUM} or later; this host has ${version}. Update sbx.`;
    case "unvalidated":
      return `sbx ${version} has not been validated with this release of the plugin (validated: ${SBX_VALIDATED}).`;
    case "unknown":
      return `Could not read sbx's version; this release of the plugin was validated with sbx ${SBX_VALIDATED}.`;
  }
}
