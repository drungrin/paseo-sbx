import { Alert, Badge, Button, Card, Dialog, Disclosure, Empty, Field, Input, Section, Skeleton, Switch, useKitTokens } from "@drungrin/paseo-ui-kit";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { ScrollView } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import type { ListedHost, TemplateView } from "../shared/hosts";
import { RULE_MAX_BYTES, RULE_NAME_PATTERN } from "../shared/rules";
import { errorMessage } from "./format";
import { Actions, HelperText, ItemRow, MonoText, ResponsiveRow } from "./frame";
import {
  useAddSkills,
  useEditTemplate,
  useImportRules,
  useImportSkills,
  useMcpRegistry,
  useRemoveRule,
  useRemoveSkill,
  useRemoveTemplate,
  useRuleText,
  useRulesLibrary,
  useSaveRule,
  useSkillsLibrary,
  useTemplates,
  useUpdateSkills,
} from "./host-queries";
import { AgentMcpList, ProfileMatrix, ProfileSummaries } from "./profile-matrix";
import { agentLabel, cellToggled, columnSet, goneItems, mcpSet, sameProfiles, templateProfiles } from "./profiles";
import { gibText, parseSkillList, repositoryProblem, resourceValue, sameName, templateCredentialsLine, templateLine, templateName, toggled, usersLine } from "./library";

/**
 * A list of names to choose from with a switch each (skills of the library, registered MCP servers),
 * the chosen ones that are gone flagged so they can be turned off.
 */
export function PickList({
  label,
  names,
  chosen,
  onChange,
  disabled = false,
  goneDetail,
  details = {},
  maxHeight,
}: {
  label: string;
  names: readonly string[];
  chosen: readonly string[];
  onChange(next: string[]): void;
  disabled?: boolean;
  /** What a chosen name not in `names` is ("no longer in the library"). */
  goneDetail: string;
  details?: Readonly<Record<string, string>>;
  /** In a dialog: the list scrolls past this height. */
  maxHeight?: number;
}) {
  const gone = chosen.filter((name) => !names.includes(name));
  const list = (
    <View role="list" accessibilityLabel={label} style={{ gap: 10 }}>
      {names.map((name, index) => (
        <ItemRow
          key={name}
          first={index === 0}
          title={name}
          monospace
          detail={details[name]}
          aside={
            <Switch
              value={chosen.includes(name)}
              disabled={disabled}
              accessibilityLabel={`${label}: ${name}`}
              onValueChange={(on) => onChange(toggled(chosen, name, on, names))}
            />
          }
        />
      ))}
      {gone.map((name, index) => (
        <ItemRow
          key={`gone:${name}`}
          first={names.length === 0 && index === 0}
          title={name}
          monospace
          detail={goneDetail}
          badge={<Badge label="Missing" tone="warning" />}
          aside={<Button label="Remove" size="sm" variant="secondary" disabled={disabled} onPress={() => onChange(chosen.filter((entry) => entry !== name))} />}
        />
      ))}
    </View>
  );
  return maxHeight ? <ScrollView style={{ maxHeight }}>{list}</ScrollView> : list;
}

/**
 * The Skills tab of Sandbox hosts: the library (sbx's skills store of the sandbox-host instance),
 * who uses each skill, and Add (from a repository), Import (this host's own skills), Update and
 * Remove. Each sandbox picks its own skills in its Skills tab.
 */
export function SkillsLibrarySection() {
  const library = useSkillsLibrary();
  const update = useUpdateSkills();
  const remove = useRemoveSkill();
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const skills = library.data?.skills ?? [];
  const updating = (skill: string | null) => update.isPending && update.variables === skill;

  return (
    <View style={{ gap: 16 }}>
      {library.error || library.data?.error ? (
        <Alert
          tone="destructive"
          title="Could not read the skills library"
          description={library.error ? errorMessage(library.error) : (library.data?.error ?? undefined)}
        />
      ) : null}
      {update.error ? (
        <Alert tone="destructive" title={update.variables ? `Could not update ${update.variables}` : "Could not update the skills"} description={errorMessage(update.error)} />
      ) : null}
      {update.isSuccess ? <Alert tone="success" title="Skills updated" description="The sandboxes that use them got the new copies." /> : null}
      {remove.error ? <Alert tone="destructive" title={`Could not remove ${String(remove.variables)}`} description={errorMessage(remove.error)} /> : null}

      <Section
        title={`Skills library${library.data && !library.data.error ? ` (${skills.length})` : ""}`}
        action={
          <Actions>
            <Button label="Add from repository" size="sm" variant="primary" onPress={() => setAdding(true)} />
            <Button label="Import from this host" size="sm" variant="secondary" onPress={() => setImporting(true)} />
            {skills.length > 0 ? (
              <Button label="Update all" busyLabel="Updating…" size="sm" variant="quiet" busy={updating(null)} disabled={update.isPending} onPress={() => update.mutate(null)} />
            ) : null}
          </Actions>
        }
      >
        <Card>
          <HelperText>
            One library for every sandbox host. Each sandbox gets copies of the skills it chooses (its Skills tab), read-only in the VM; a change
            here refreshes the sandboxes that use the skill.
          </HelperText>
          {library.isLoading ? <Skeleton lines={3} height={16} /> : null}
          {library.data && !library.data.error && skills.length === 0 ? (
            <Empty
              title="No skills yet"
              description="Add skills from a GitHub repository or a git URL, or import the ones in this host's skills folders."
              action={<Button label="Add from repository" size="sm" variant="primary" onPress={() => setAdding(true)} />}
            />
          ) : (
            <View role="list" accessibilityLabel="Skills library" style={{ gap: 12 }}>
              {skills.map((skill, index) => (
                <ItemRow
                  key={skill.name}
                  first={index === 0}
                  title={skill.name}
                  monospace
                  detail={usersLine(skill.hosts, skill.templates)}
                  badge={skill.hosts.length + skill.templates.length > 0 ? <Badge label="In use" tone="primary" /> : undefined}
                  aside={
                    <>
                      <Button label="Update" busyLabel="Updating…" size="sm" variant="secondary" busy={updating(skill.name)} disabled={update.isPending} onPress={() => update.mutate(skill.name)} />
                      <Button
                        label="Remove"
                        size="sm"
                        variant="quiet"
                        busy={remove.isPending && remove.variables === skill.name}
                        onPress={() => {
                          remove.reset();
                          setRemoving(skill.name);
                        }}
                      />
                    </>
                  }
                />
              ))}
            </View>
          )}
          {library.data?.store ? (
            <Disclosure title="Technical details" summary="sbx skills store">
              <MonoText muted>{`Store: ${library.data.store}`}</MonoText>
            </Disclosure>
          ) : null}
        </Card>
      </Section>

      <AddSkillsDialog visible={adding} onClose={() => setAdding(false)} />
      <ImportSkillsDialog visible={importing} onClose={() => setImporting(false)} />

      <Dialog
        visible={removing !== null}
        title={removing ? `Remove ${removing}?` : "Remove skill?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Remove from library"
              variant="danger"
              busy={remove.isPending}
              onPress={() => {
                if (!removing) return;
                const skill = removing;
                setRemoving(null);
                remove.mutate(skill);
              }}
            />
          </>
        }
      >
        <HelperText>
          This removes the skill from the library. It is refused while a sandbox has it chosen or a template has it (drop it there first).
        </HelperText>
      </Dialog>
    </View>
  );
}

function AddSkillsDialog({ visible, onClose }: { visible: boolean; onClose(): void }) {
  const add = useAddSkills();
  const [repository, setRepository] = useState("");
  const [names, setNames] = useState("");
  const [replace, setReplace] = useState(false);
  const repoError = repository.trim() ? repositoryProblem(repository) : null;
  const parsed = parseSkillList(names);
  const namesError = parsed.invalid.length > 0 ? `Not a skill name: ${parsed.invalid.join(", ")}` : null;
  const complete = repository.trim() !== "" && !repoError && !namesError;

  function submit() {
    if (!complete || add.isPending) return;
    add.mutate(
      { repository: repository.trim(), ...(parsed.skills.length > 0 ? { skills: parsed.skills } : {}), ...(replace ? { replace: true } : {}) },
      {
        onSuccess: () => {
          setRepository("");
          setNames("");
          setReplace(false);
          onClose();
        },
      },
    );
  }

  return (
    <Dialog
      visible={visible}
      title="Add skills from a repository"
      onClose={onClose}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={onClose} />
          <Button label="Add skills" busyLabel="Adding…" variant="primary" busy={add.isPending} disabled={!complete} onPress={submit} />
        </>
      }
    >
      <View style={{ gap: 12 }}>
        <Field label="Repository" hint="GitHub owner/repository, or a remote git URL. sbx refuses local paths." error={repoError}>
          <Input
            value={repository}
            onChangeText={setRepository}
            accessibilityLabel="Skills repository"
            placeholder="owner/repository"
            monospace
            invalid={Boolean(repoError)}
          />
        </Field>
        <Field label="Skills (optional)" hint="Names separated by commas or spaces. Leave empty for every skill in the repository." error={namesError}>
          <Input value={names} onChangeText={setNames} accessibilityLabel="Skill names" placeholder="skill-one, skill-two" monospace invalid={Boolean(namesError)} />
        </Field>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flex: 1 }}>
            <HelperText>Replace skills of the same name already in the library (the sandboxes that use them get the new copies).</HelperText>
          </View>
          <Switch value={replace} onValueChange={setReplace} accessibilityLabel="Replace skills of the same name" />
        </View>
        {add.error ? <Alert tone="destructive" title="Could not add skills" description={errorMessage(add.error)} /> : null}
      </View>
    </Dialog>
  );
}

function ImportSkillsDialog({ visible, onClose }: { visible: boolean; onClose(): void }) {
  const run = useImportSkills();
  const [replace, setReplace] = useState(false);

  return (
    <Dialog
      visible={visible}
      title="Import this host's skills"
      onClose={onClose}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={onClose} />
          <Button
            label={replace ? "Import and replace" : "Import"}
            busyLabel="Importing…"
            variant={replace ? "danger" : "primary"}
            busy={run.isPending}
            onPress={() =>
              run.mutate(replace, {
                onSuccess: () => {
                  setReplace(false);
                  onClose();
                },
              })
            }
          />
        </>
      }
    >
      <View style={{ gap: 12 }}>
        <HelperText>
          Copies the skills in this host's own skills folders (such as ~/.agents/skills and ~/.claude/skills) into the library. Nothing changes in
          those folders.
        </HelperText>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flex: 1 }}>
            <HelperText>Replace skills of the same name already in the library.</HelperText>
          </View>
          <Switch value={replace} onValueChange={setReplace} accessibilityLabel="Replace library skills of the same name" />
        </View>
        {replace ? (
          <Alert
            tone="warning"
            title="Same-name skills will be replaced"
            description="The library's copy of each skill with the same name is overwritten by this host's, and the sandboxes that use it get the new copy at once."
          />
        ) : null}
        {run.error ? <Alert tone="destructive" title="Could not import skills" description={errorMessage(run.error)} /> : null}
      </View>
    </Dialog>
  );
}

/**
 * The Rules tab of Sandbox hosts: the rules library (the plugin's own folder of agent instructions;
 * sbx has none), who uses each rule, Add, Edit, Import (this host's ~/.claude/rules, folders kept)
 * and Remove (refused while a sandbox or template has the rule, naming them). Each sandbox chooses
 * each agent's rules in its Rules tab.
 */
export function RulesLibrarySection() {
  const library = useRulesLibrary();
  const remove = useRemoveRule();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ title: string; description: string; tone: "success" | "warning" } | null>(null);
  const rules = library.data?.rules ?? [];

  return (
    <View style={{ gap: 16 }}>
      {library.error ? <Alert tone="destructive" title="Could not read the rules library" description={errorMessage(library.error)} /> : null}
      {remove.error ? <Alert tone="destructive" title={`Could not remove ${String(remove.variables)}`} description={errorMessage(remove.error)} /> : null}
      {notice ? <Alert tone={notice.tone} title={notice.title} description={notice.description} /> : null}

      <Section
        title={`Rules library${library.data ? ` (${rules.length})` : ""}`}
        action={
          <Actions>
            <Button label="Add rule" size="sm" variant="primary" onPress={() => setEditing("new")} />
            <Button label="Import from this host" size="sm" variant="secondary" onPress={() => setImporting(true)} />
          </Actions>
        }
      >
        <Card>
          <HelperText>
            One library of agent rules for every sandbox host: Markdown instructions, one file each. A sandbox gives each agent the rules chosen for it
            (its Rules tab), where that agent alone reads instructions. A change here reaches the sandboxes that use the rule from their agents' next
            session.
          </HelperText>
          {library.isLoading ? <Skeleton lines={3} height={16} /> : null}
          {library.data && rules.length === 0 ? (
            <Empty
              title="No rules yet"
              description="Add a rule, or import the ones in this host's ~/.claude/rules."
              action={<Button label="Import from this host" size="sm" variant="primary" onPress={() => setImporting(true)} />}
            />
          ) : (
            <View role="list" accessibilityLabel="Rules library" style={{ gap: 12 }}>
              {rules.map((rule, index) => (
                <ItemRow
                  key={rule.name}
                  first={index === 0}
                  title={rule.name}
                  monospace
                  detail={`${usersLine(rule.hosts, rule.templates)} · ${rule.bytes < 1024 ? `${rule.bytes} B` : `${Math.ceil(rule.bytes / 1024)} KiB`}${
                    rule.conditional ? " · conditional (paths:): only Claude Code reads that; the other agents get it for every file" : ""
                  }`}
                  badge={
                    <>
                      {rule.hosts.length + rule.templates.length > 0 ? <Badge label="In use" tone="primary" /> : null}
                      {rule.conditional ? <Badge label="Conditional" tone="neutral" /> : null}
                    </>
                  }
                  aside={
                    <>
                      <Button label="Edit" size="sm" variant="secondary" onPress={() => setEditing(rule.name)} />
                      <Button
                        label="Remove"
                        size="sm"
                        variant="quiet"
                        busy={remove.isPending && remove.variables === rule.name}
                        onPress={() => {
                          remove.reset();
                          setRemoving(rule.name);
                        }}
                      />
                    </>
                  }
                />
              ))}
            </View>
          )}
          {library.data?.folder ? (
            <Disclosure title="Technical details" summary="Rules folder">
              <MonoText muted>{`Folder: ${library.data.folder}`}</MonoText>
            </Disclosure>
          ) : null}
        </Card>
      </Section>

      {editing !== null ? (
        <RuleEditorDialog
          key={editing}
          name={editing === "new" ? null : editing}
          taken={rules.map((rule) => rule.name)}
          onClose={() => setEditing(null)}
          onSaved={(name, syncErrors) =>
            setNotice(
              syncErrors.length > 0
                ? { tone: "warning", title: `${name} saved, but not every sandbox got it`, description: syncErrors.map((entry) => `${entry.host}: ${entry.error}`).join("\n") }
                : { tone: "success", title: `${name} saved`, description: "The sandboxes that use it get it from their agents' next session." },
            )
          }
        />
      ) : null}
      {importing ? <ImportRulesDialog visible onClose={() => setImporting(false)} onDone={setNotice} /> : null}

      <Dialog
        visible={removing !== null}
        title={removing ? `Remove ${removing}?` : "Remove rule?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Remove from library"
              variant="danger"
              busy={remove.isPending}
              onPress={() => {
                if (!removing) return;
                const rule = removing;
                setRemoving(null);
                setNotice(null);
                remove.mutate(rule);
              }}
            />
          </>
        }
      >
        <HelperText>This deletes the rule from the library. It is refused while a sandbox or a template has it (take it out there first).</HelperText>
      </Dialog>
    </View>
  );
}

/** Add a rule (a name and its Markdown), or change one's text. */
function RuleEditorDialog({
  name,
  taken,
  onClose,
  onSaved,
}: {
  /** The rule edited; null: a new one. */
  name: string | null;
  taken: readonly string[];
  onClose(): void;
  onSaved(name: string, syncErrors: readonly { host: string; error: string }[]): void;
}) {
  const tokens = useKitTokens();
  const save = useSaveRule();
  const current = useRuleText(name);
  const [newName, setNewName] = useState("");
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? current.data?.text ?? "";
  const trimmedName = newName.trim().replace(/\.md$/, "");
  const nameError =
    name !== null
      ? null
      : trimmedName === ""
        ? null
        : !RULE_NAME_PATTERN.test(trimmedName)
          ? "Letters, digits, '.', '-' and '_', with '/' between folders (frontend/style)."
          : taken.includes(trimmedName)
            ? "A rule of that name is in the library: edit it instead."
            : null;
  const tooBig = new TextEncoder().encode(shown).length > RULE_MAX_BYTES;
  const valid = (name !== null || (trimmedName !== "" && !nameError)) && shown.trim() !== "" && !tooBig && (name === null || current.data !== undefined);
  const changed = name === null || (text !== null && text !== current.data?.text);

  function submit() {
    if (!valid || !changed || save.isPending) return;
    const target = name ?? trimmedName;
    save.mutate(
      { name: target, text: shown, ...(name !== null ? { replace: true } : {}) },
      {
        onSuccess: (result) => {
          onSaved(result.name, result.syncErrors);
          onClose();
        },
      },
    );
  }

  return (
    <Dialog
      visible
      title={name ? `Edit ${name}` : "Add a rule"}
      onClose={onClose}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={onClose} />
          <Button label="Save rule" busyLabel="Saving…" variant="primary" busy={save.isPending} disabled={!valid || !changed} onPress={submit} />
        </>
      }
    >
      <View style={{ gap: 12 }}>
        {name === null ? (
          <Field label="Name" hint="Its path in the library, without .md. Folders are kept (frontend/style)." error={nameError}>
            <Input value={newName} onChangeText={setNewName} accessibilityLabel="Rule name" placeholder="team-workflow" monospace invalid={Boolean(nameError)} />
          </Field>
        ) : null}
        {name !== null && current.isLoading ? <Skeleton lines={4} height={14} /> : null}
        {current.error ? (
          <Alert
            tone="destructive"
            title="Could not read the rule"
            description={errorMessage(current.error)}
            action={<Button label="Retry" size="sm" variant="secondary" busy={current.isFetching} onPress={() => void current.refetch()} />}
          />
        ) : null}
        {name === null || current.data ? (
          <Field
            label="Text (Markdown)"
            hint="A `paths:` frontmatter makes it conditional for Claude Code only; the other agents get the text without its frontmatter, for every file."
            error={tooBig ? `A rule is at most ${RULE_MAX_BYTES / 1024} KiB.` : null}
          >
            <TextInput
              value={shown}
              onChangeText={setText}
              multiline
              accessibilityLabel="Rule text"
              placeholder="## Team workflow"
              placeholderTextColor={tokens.subtleForeground}
              style={{
                minHeight: 220,
                maxHeight: 420,
                borderWidth: 1,
                borderColor: tooBig ? tokens.tones.destructive.solid : tokens.input,
                borderRadius: 8,
                padding: 10,
                color: tokens.foreground,
                fontSize: 13,
                lineHeight: 19,
                fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
                textAlignVertical: "top",
              }}
            />
          </Field>
        ) : null}
        {save.error ? <Alert tone="destructive" title="Could not save the rule" description={errorMessage(save.error)} /> : null}
      </View>
    </Dialog>
  );
}

function ImportRulesDialog({
  visible,
  onClose,
  onDone,
}: {
  visible: boolean;
  onClose(): void;
  onDone(notice: { title: string; description: string; tone: "success" | "warning" }): void;
}) {
  const run = useImportRules();
  const [replace, setReplace] = useState(false);

  return (
    <Dialog
      visible={visible}
      title="Import this host's rules"
      onClose={onClose}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={onClose} />
          <Button
            label={replace ? "Import and replace" : "Import"}
            busyLabel="Importing…"
            variant={replace ? "danger" : "primary"}
            busy={run.isPending}
            onPress={() =>
              run.mutate(replace, {
                onSuccess: (result) => {
                  setReplace(false);
                  onClose();
                  const lines = [
                    result.added.length > 0 ? `Added: ${result.added.join(", ")}.` : null,
                    result.replaced.length > 0 ? `Replaced: ${result.replaced.join(", ")}.` : null,
                    result.unchanged.length > 0 ? `Already the same: ${result.unchanged.join(", ")}.` : null,
                    ...result.skipped.map((entry) => `Skipped ${entry.path}: ${entry.reason}.`),
                    ...result.syncErrors.map((entry) => `${entry.host} did not get the new text: ${entry.error}.`),
                  ].filter((line): line is string => line !== null);
                  onDone({
                    tone: result.skipped.length + result.syncErrors.length > 0 ? "warning" : "success",
                    title: `Imported from ${result.folder}`,
                    description: lines.join("\n") || "Nothing to import.",
                  });
                },
              })
            }
          />
        </>
      }
    >
      <View style={{ gap: 12 }}>
        <HelperText>
          Copies the rules in this host's ~/.claude/rules (Claude Code's user rules, folders kept) into the library. Nothing changes in that folder.
        </HelperText>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flex: 1 }}>
            <HelperText>Replace rules of the same name that have another text in the library.</HelperText>
          </View>
          <Switch value={replace} onValueChange={setReplace} accessibilityLabel="Replace library rules of the same name" />
        </View>
        {replace ? (
          <Alert
            tone="warning"
            title="Same-name rules will be replaced"
            description="The library's text of each rule with the same name is overwritten by this host's, and the sandboxes that use it get it from their agents' next session."
          />
        ) : null}
        {run.error ? <Alert tone="destructive" title="Could not import rules" description={errorMessage(run.error)} /> : null}
      </View>
    </Dialog>
  );
}

/**
 * The Templates tab of Sandbox hosts: each template with what it stores and lacks, each agent's
 * profile, the skills, rules and MCP servers it has that are gone, Edit (name, each agent's skills,
 * rules and MCP, the MCP servers, resources) and Delete. A sandbox is
 * created from one in New sandbox workspace; any working sandbox becomes one from its Details.
 */
export function TemplatesSection({ hosts }: { hosts: readonly ListedHost[] }) {
  const templates = useTemplates();
  const remove = useRemoveTemplate();
  const [editing, setEditing] = useState<TemplateView | null>(null);
  const [removing, setRemoving] = useState<TemplateView | null>(null);
  const list = templates.data?.templates ?? [];

  return (
    <View style={{ gap: 16 }}>
      {templates.error ? <Alert tone="destructive" title="Could not load templates" description={errorMessage(templates.error)} /> : null}
      {templates.data?.error ? <Alert tone="warning" title="Missing skills and MCP servers cannot be checked" description={templates.data.error} /> : null}
      {remove.error ? <Alert tone="destructive" title="Could not delete the template" description={errorMessage(remove.error)} /> : null}

      <Section title={`Templates${templates.data ? ` (${list.length})` : ""}`}>
        <Card>
          <HelperText>
            A template is what a new sandbox starts from: agents with their access and credentials, each agent's skills, rules and MCP, the MCP servers and resources. Pick one at the top
            of New sandbox workspace; turn any working sandbox into one from its Details. A template is a copy: changing it changes no sandbox.
          </HelperText>
          {templates.isLoading ? <Skeleton lines={3} height={16} /> : null}
          {templates.data && list.length === 0 ? (
            <Empty
              title="No templates yet"
              description={hosts.length > 0 ? "Open a sandbox's Details and use Turn into a template, or save one from New sandbox workspace." : "Save one from New sandbox workspace."}
            />
          ) : (
            <View role="list" accessibilityLabel="Templates" style={{ gap: 12 }}>
              {list.map((template, index) => {
                const credentials = templateCredentialsLine(template);
                const gone = [...(template.missingSkills ?? []), ...(template.missingMcp ?? []), ...template.missingRules];
                return (
                  <ItemRow
                    key={template.id}
                    first={index === 0}
                    title={template.name}
                    badge={
                      <>
                        {credentials.missing.length > 0 ? <Badge label={`${credentials.missing.length} missing`} tone="warning" /> : null}
                        {gone.length > 0 ? <Badge label="Needs edit" tone="destructive" /> : null}
                      </>
                    }
                    detail={
                      <View style={{ gap: 2 }}>
                        <HelperText>{templateLine(template)}</HelperText>
                        {template.from ? <HelperText>{`From sandbox ${template.from}`}</HelperText> : null}
                        {credentials.stored.length > 0 ? <HelperText>{`Stores ${credentials.stored.join(", ")}`}</HelperText> : null}
                        {credentials.missing.length > 0 ? (
                          <HelperText tone="warning">{`Lacks ${credentials.missing.join(", ")}: New sandbox asks for ${credentials.missing.length === 1 ? "it" : "them"}`}</HelperText>
                        ) : null}
                        {template.missingSkills && template.missingSkills.length > 0 ? (
                          <HelperText tone="destructive">{`Skills no longer in the library: ${template.missingSkills.join(", ")}`}</HelperText>
                        ) : null}
                        {template.missingMcp && template.missingMcp.length > 0 ? (
                          <HelperText tone="destructive">{`MCP servers no longer registered: ${template.missingMcp.join(", ")}`}</HelperText>
                        ) : null}
                        {template.missingRules.length > 0 ? (
                          <HelperText tone="destructive">{`Rules no longer in the rules library: ${template.missingRules.join(", ")}`}</HelperText>
                        ) : null}
                        <ProfileSummaries profiles={templateProfiles(template, template.agents)} note={false} />
                      </View>
                    }
                    aside={
                      <>
                        <Button label="Edit" size="sm" variant="secondary" onPress={() => setEditing(template)} />
                        <Button
                          label="Delete"
                          size="sm"
                          variant="quiet"
                          busy={remove.isPending && remove.variables === template.id}
                          onPress={() => {
                            remove.reset();
                            setRemoving(template);
                          }}
                        />
                      </>
                    }
                  />
                );
              })}
            </View>
          )}
        </Card>
      </Section>

      {editing ? <EditTemplateDialog key={editing.id} template={editing} templates={list} onClose={() => setEditing(null)} /> : null}

      <Dialog
        visible={removing !== null}
        title={removing ? `Delete the template ${removing.name}?` : "Delete template?"}
        onClose={() => setRemoving(null)}
        actions={
          <>
            <Button label="Cancel" variant="secondary" onPress={() => setRemoving(null)} />
            <Button
              label="Delete template"
              variant="danger"
              busy={remove.isPending}
              onPress={() => {
                if (!removing) return;
                const id = removing.id;
                setRemoving(null);
                remove.mutate(id);
              }}
            />
          </>
        }
      >
        <HelperText>This deletes the template and the credentials it stores. Sandboxes created from it are not touched.</HelperText>
      </Dialog>
    </View>
  );
}

/**
 * Rename a template and change each agent's skills, rules and MCP, its MCP servers, memory and CPUs.
 * Agents and credentials change by saving it again.
 */
function EditTemplateDialog({ template, templates, onClose }: { template: TemplateView; templates: readonly TemplateView[]; onClose(): void }) {
  const edit = useEditTemplate();
  const library = useSkillsLibrary();
  const rulesLibrary = useRulesLibrary();
  const registry = useMcpRegistry();
  const original = templateProfiles(template, template.agents);
  const [name, setName] = useState(template.name);
  const [profiles, setProfiles] = useState(original);
  const [mcp, setMcp] = useState<string[]>(template.mcp);
  const memoryText = gibText(template.memoryMiB);
  const cpusText = template.cpus === null ? "" : String(template.cpus);
  const [memory, setMemory] = useState(memoryText);
  const [cpus, setCpus] = useState(cpusText);

  const trimmed = templateName(name);
  const taken = trimmed ? sameName(templates.filter((entry) => entry.id !== template.id), trimmed) : null;
  const memoryMiB = resourceValue(memory, { min: 1, scale: 1024, inherited: { text: memoryText, value: template.memoryMiB } });
  const cpuCount = resourceValue(cpus, { min: 1, inherited: { text: cpusText, value: template.cpus } });
  const skillNames = library.data && !library.data.error ? library.data.skills.map((skill) => skill.name) : null;
  const ruleNames = rulesLibrary.data ? rulesLibrary.data.rules.map((rule) => rule.name) : null;
  const serverNames = registry.data?.listed ? registry.data.servers.map((server) => server.name) : null;
  const same = (a: readonly string[], b: readonly string[]) => a.join() === b.join();
  const profilesChanged = !sameProfiles(profiles, original);
  const changed =
    trimmed !== template.name || profilesChanged || !same(mcp, template.mcp) || memoryMiB !== template.memoryMiB || cpuCount !== template.cpus;
  // Profiles are checked against both libraries on the server: a change waits for them to be read.
  const listsReady = !profilesChanged || (skillNames !== null && ruleNames !== null);
  const valid = trimmed !== null && !taken && memoryMiB !== "invalid" && cpuCount !== "invalid" && listsReady;
  const columns = profiles.map((profile) => ({ id: profile.id, label: agentLabel(profile.id) }));
  const has = (field: "skills" | "rules") => (column: string, item: string) => (profiles.find((profile) => profile.id === column)?.[field] ?? []).includes(item);

  function submit() {
    if (!valid || !changed || edit.isPending) return;
    edit.mutate(
      {
        id: template.id,
        ...(trimmed !== template.name ? { name: trimmed! } : {}),
        // Only the profiles changed: the server keeps the others as they are (and does not check them).
        ...(profilesChanged
          ? {
              profiles: profiles
                .filter((profile) => !sameProfiles([profile], original.filter((entry) => entry.id === profile.id)))
                .map((profile) => ({ id: profile.id, skills: profile.skills, rules: profile.rules, mcp: profile.mcp })),
            }
          : {}),
        ...(!same(mcp, template.mcp) ? { mcp } : {}),
        ...(memoryMiB !== template.memoryMiB ? { memoryMiB } : {}),
        ...(cpuCount !== template.cpus ? { cpus: cpuCount } : {}),
      },
      { onSuccess: onClose },
    );
  }

  return (
    <Dialog
      visible
      title={`Edit ${template.name}`}
      onClose={onClose}
      actions={
        <>
          <Button label="Cancel" variant="secondary" onPress={onClose} />
          <Button label="Save template" busyLabel="Saving…" variant="primary" busy={edit.isPending} disabled={!valid || !changed} onPress={submit} />
        </>
      }
    >
      <View style={{ gap: 14 }}>
        <Field label="Name" error={trimmed === null ? "1 to 80 characters." : taken ? `There is a template named "${taken.name}".` : null}>
          <Input value={name} onChangeText={setName} accessibilityLabel="Template name" invalid={trimmed === null || Boolean(taken)} />
        </Field>
        <Field label="Skills per agent">
          {skillNames ? (
            skillNames.length + goneItems(profiles, "skills", skillNames).length > 0 ? (
              <ProfileMatrix
                maxHeight={220}
                label="Template skills"
                names={skillNames}
                columns={columns}
                isOn={has("skills")}
                onCell={(column, item, on) => setProfiles(cellToggled(profiles, column, "skills", item, on, skillNames))}
                onColumn={(column, on) => setProfiles(columnSet(profiles, column, "skills", skillNames, on))}
                gone={goneItems(profiles, "skills", skillNames)}
                goneDetail="No longer in the library: turn it off to create from this template."
              />
            ) : (
              <HelperText>The skills library is empty.</HelperText>
            )
          ) : library.isLoading ? (
            <Skeleton lines={2} height={14} />
          ) : (
            <HelperText tone="warning">The skills library cannot be read now: the profiles cannot be changed until it can.</HelperText>
          )}
        </Field>
        <Field label="Rules per agent">
          {ruleNames ? (
            ruleNames.length + goneItems(profiles, "rules", ruleNames).length > 0 ? (
              <ProfileMatrix
                maxHeight={200}
                label="Template rules"
                names={ruleNames}
                columns={columns}
                isOn={has("rules")}
                onCell={(column, item, on) => setProfiles(cellToggled(profiles, column, "rules", item, on, ruleNames))}
                onColumn={(column, on) => setProfiles(columnSet(profiles, column, "rules", ruleNames, on))}
                gone={goneItems(profiles, "rules", ruleNames)}
                goneDetail="No longer in the rules library: turn it off to create from this template."
              />
            ) : (
              <HelperText>The rules library is empty.</HelperText>
            )
          ) : rulesLibrary.isLoading ? (
            <Skeleton lines={2} height={14} />
          ) : (
            <HelperText tone="warning">The rules library cannot be read now: the profiles cannot be changed until it can.</HelperText>
          )}
        </Field>
        <Field label="MCP per agent" hint="An agent gets every MCP server of the sandbox, or none.">
          <AgentMcpList profiles={profiles} disabled={skillNames === null || ruleNames === null} onChange={(agent, on) => setProfiles(mcpSet(profiles, agent, on))} />
        </Field>
        <Field label={`MCP servers (${mcp.length})`}>
          {serverNames ? (
            serverNames.length + mcp.length > 0 ? (
              <PickList maxHeight={180} label="Template MCP servers" names={serverNames} chosen={mcp} onChange={setMcp} goneDetail="No longer registered: remove it to create from this template." />
            ) : (
              <HelperText>No MCP servers are registered.</HelperText>
            )
          ) : registry.isLoading ? (
            <Skeleton lines={2} height={14} />
          ) : (
            <HelperText tone="warning">The MCP servers cannot be listed now: they stay as they are.</HelperText>
          )}
        </Field>
        <ResponsiveRow compact={false}>
          <View style={{ flex: 1 }}>
            <Field label="Memory (GiB)" hint="Empty: sbx's default." error={memoryMiB === "invalid" ? "Whole number, 1 or more." : null}>
              <Input value={memory} onChangeText={setMemory} accessibilityLabel="Template memory in GiB" placeholder="Default" keyboardType="number-pad" monospace invalid={memoryMiB === "invalid"} />
            </Field>
          </View>
          <View style={{ flex: 1 }}>
            <Field label="CPUs" hint="Empty: sbx's default." error={cpuCount === "invalid" ? "Whole number, 1 or more." : null}>
              <Input value={cpus} onChangeText={setCpus} accessibilityLabel="Template CPU count" placeholder="Default" keyboardType="number-pad" monospace invalid={cpuCount === "invalid"} />
            </Field>
          </View>
        </ResponsiveRow>
        <HelperText>Agents, their access and credentials change by saving the template again: from a sandbox's Details, or from New sandbox with this template picked.</HelperText>
        {edit.error ? <Alert tone="destructive" title="Could not save the template" description={errorMessage(edit.error)} /> : null}
      </View>
    </Dialog>
  );
}
