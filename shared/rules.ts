/**
 * Rule names the plugin keeps: a file's path in the rules library without `.md`, folders kept
 * (`frontend/style`), as Claude Code's `~/.claude/rules` organises them. Each part starts with a
 * letter or digit and has letters, digits, `.`, `-` and `_`; never `..` nor an absolute path.
 */
export const RULE_NAME_PATTERN = /^(?=.{1,200}$)[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** A rule's text at most, in bytes: a rule is instructions, not a document. */
export const RULE_MAX_BYTES = 256 * 1024;

const FRONTMATTER = /^---[ \t]*\r?\n(?:---[ \t]*(?:\r?\n|$)|([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$))/;

/** A rule's text without its YAML frontmatter (`---` … `---` at the top), for agents that do not read it. */
export function stripFrontmatter(text: string): string {
  return text.replace(FRONTMATTER, "");
}

/**
 * A conditional rule: its frontmatter has `paths:`, which only Claude Code reads (the rule then loads
 * for those files alone). Other agents get its text for every file.
 */
export function isConditional(text: string): boolean {
  const match = FRONTMATTER.exec(text);
  return match !== null && /^paths\s*:/m.test(match[1] ?? "");
}

/**
 * One instructions file from several rules, for agents that read a single file (Antigravity, Pi,
 * Codex's block): each rule's text without its frontmatter, in the order given, a blank line apart.
 * Empty for no rules.
 */
export function concatRules(rules: readonly { name: string; text: string }[]): string {
  const parts = rules.map((rule) => stripFrontmatter(rule.text).trim()).filter((text) => text.length > 0);
  return parts.length === 0 ? "" : `${parts.join("\n\n")}\n`;
}
