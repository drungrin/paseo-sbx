/**
 * Additional CLIs: agent CLIs a sandbox got besides its session's agent in the old model. Only
 * their settings remain (`cliTools`, and `cliTools`/`cliScope` per repository) until sandbox hosts
 * get them in their own change.
 */
export const CLI_IDS = ["claude", "codex", "muse", "agy"] as const;
export type CliId = (typeof CLI_IDS)[number];

/** Where a repository's additional CLIs keep their credential: shared, or per sandbox. */
export const CLI_SCOPES = ["global", "sandbox"] as const;
export type CliScope = (typeof CLI_SCOPES)[number];
