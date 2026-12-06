import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEMPLATE_ID, templateSchema, type Template } from "../../shared/hosts";
import { readCredentials, templateCredentialsFile, writeCredentials, type Credentials } from "./credentials";
import type { HostPaths } from "./paths";

/**
 * Templates on disk: one file per template (`templates/<id>.json`), its credentials' values apart
 * (`credentials/templates/<id>.json`, `credentials.ts`). The plugin's server cannot write plugin
 * settings, so these files are the templates.
 */
function templatesDir(paths: HostPaths): string {
  return join(paths.root, "templates");
}

function templateFile(paths: HostPaths, id: string): string {
  if (!TEMPLATE_ID.test(id)) throw new Error(`not a template id: ${JSON.stringify(id)}`);
  return join(templatesDir(paths), `${id}.json`);
}

export function newTemplateId(): string {
  return `t-${randomBytes(6).toString("hex")}`;
}

/** A template, or null when there is none of that id (or its file cannot be read: logged). */
export function readTemplate(paths: HostPaths, id: string): Template | null {
  let text: string;
  try {
    text = readFileSync(templateFile(paths, id), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return templateSchema.parse(JSON.parse(text));
  } catch (error) {
    console.warn(`[paseo-sbx] template ${id} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Every template that can be read, by name. */
export function listTemplates(paths: HostPaths): Template[] {
  let files: string[];
  try {
    files = readdirSync(templatesDir(paths));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return files
    .flatMap((file) => {
      const id = file.endsWith(".json") ? file.slice(0, -".json".length) : "";
      return TEMPLATE_ID.test(id) ? [readTemplate(paths, id)] : [];
    })
    .filter((template): template is Template => template !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A template of that name (names are unique, ignoring case). */
export function templateNamed(paths: HostPaths, name: string): Template | null {
  const wanted = name.trim().toLowerCase();
  return listTemplates(paths).find((template) => template.name.toLowerCase() === wanted) ?? null;
}

/** Writes a template and, when given, replaces its credentials (written first: a template never points at values it lacks). */
export function writeTemplate(paths: HostPaths, template: Template, credentials?: Credentials): Template {
  const parsed = templateSchema.parse(template);
  if (credentials) writeCredentials(templateCredentialsFile(paths, parsed.id), credentials);
  const dir = templatesDir(paths);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = templateFile(paths, parsed.id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return parsed;
}

export function readTemplateCredentials(paths: HostPaths, id: string): Credentials {
  return readCredentials(templateCredentialsFile(paths, id));
}

export function removeTemplate(paths: HostPaths, id: string): boolean {
  const file = templateFile(paths, id);
  const existed = existsSync(file);
  rmSync(file, { force: true });
  rmSync(templateCredentialsFile(paths, id), { force: true });
  return existed;
}

/** Every skill a template gives: its skills and its profiles' (each once). */
export function templateSkills(template: Pick<Template, "skills" | "profiles">): string[] {
  return [...new Set([...template.skills, ...template.profiles.flatMap((profile) => profile.skills)])];
}

/** The templates that have a skill, or an MCP server: the library and the registry refuse to remove it while they do. */
export function templatesWithSkill(paths: HostPaths, skill: string): { id: string; name: string }[] {
  return listTemplates(paths)
    .filter((template) => templateSkills(template).includes(skill))
    .map(({ id, name }) => ({ id, name }));
}

export function templatesWithMcp(paths: HostPaths, server: string): { id: string; name: string }[] {
  return listTemplates(paths)
    .filter((template) => template.mcp.includes(server))
    .map(({ id, name }) => ({ id, name }));
}
