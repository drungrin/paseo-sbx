/**
 * Skill names the plugin copies: one folder name in sbx's skills store (letters, digits, `.`, `-`
 * and `_`, starting with a letter or digit), never a path.
 */
export const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
