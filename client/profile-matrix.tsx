import { Badge, Button, Switch, useKitTokens } from "@drungrin/paseo-ui-kit";
import { ScrollView } from "@getpaseo/plugin/client/react-native";
import { Platform, Text, View } from "react-native";
import type { AgentProfile } from "../shared/profiles";
import { HelperText, ItemRow } from "./frame";
import { agentLabel, profileSummary, REPOSITORY_FILES_NOTE } from "./profiles";

/** A column of a matrix: one agent, or (a shared VM) every agent at once. */
export interface MatrixColumn {
  id: string;
  label: string;
}

const CELL = 92;

/**
 * Items in rows (skills, rules), agents in columns, a switch in each cell and All / None per column.
 * A chosen item no longer in `names` is listed after them, flagged, so it can be turned off. Scrolls
 * sideways when the columns do not fit.
 */
export function ProfileMatrix({
  label,
  names,
  columns,
  isOn,
  onCell,
  onColumn,
  disabled = false,
  busy = null,
  gone = [],
  goneDetail,
  details = {},
  maxHeight,
}: {
  /** What the items are, for screen readers ("Skills"). */
  label: string;
  names: readonly string[];
  columns: readonly MatrixColumn[];
  isOn(column: string, name: string): boolean;
  onCell(column: string, name: string, on: boolean): void;
  /** All (true) or None (false) for a column; absent: no column buttons. */
  onColumn?(column: string, on: boolean): void;
  disabled?: boolean;
  /** The cell being applied (`column:name`), shown as such. */
  busy?: string | null;
  gone?: readonly string[];
  goneDetail: string;
  details?: Readonly<Record<string, string>>;
  /** In a dialog or a form: the rows scroll past this height. */
  maxHeight?: number;
}) {
  const tokens = useKitTokens();
  const rows = [...names, ...gone.filter((name) => !names.includes(name))];
  const mono = Platform.OS === "ios" ? "Menlo" : "monospace";

  const header = (
    <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: tokens.border }}>
      <View style={{ flex: 1, minWidth: 160 }}>
        <Text style={{ color: tokens.mutedForeground, fontSize: 12, fontWeight: "600" }}>{label}</Text>
      </View>
      {columns.map((column) => (
        <View key={column.id} style={{ width: CELL, alignItems: "center", gap: 4 }}>
          <Text numberOfLines={2} style={{ color: tokens.foreground, fontSize: 12, fontWeight: "600", textAlign: "center" }}>
            {column.label}
          </Text>
          {onColumn ? (
            <View style={{ flexDirection: "row", gap: 2 }}>
              <Button label="All" size="sm" variant="quiet" disabled={disabled || names.length === 0} onPress={() => onColumn(column.id, true)} />
              <Button label="None" size="sm" variant="quiet" disabled={disabled} onPress={() => onColumn(column.id, false)} />
            </View>
          ) : null}
        </View>
      ))}
    </View>
  );

  const body = (
    <View role="list" accessibilityLabel={label} style={{ gap: 0 }}>
      {rows.map((name, index) => {
        const missing = !names.includes(name);
        return (
          <View
            key={name}
            role="listitem"
            style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, borderTopWidth: index === 0 ? 0 : 1, borderTopColor: tokens.border }}
          >
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                <Text selectable style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600", fontFamily: mono }}>
                  {name}
                </Text>
                {missing ? <Badge label="Missing" tone="warning" /> : null}
              </View>
              {missing ? (
                <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>{goneDetail}</Text>
              ) : details[name] ? (
                <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>{details[name]}</Text>
              ) : null}
            </View>
            {columns.map((column) => {
              const on = isOn(column.id, name);
              return (
                <View key={column.id} style={{ width: CELL, alignItems: "center" }}>
                  {busy === `${column.id}:${name}` ? (
                    <Badge label="Applying…" tone="primary" />
                  ) : (
                    <Switch
                      value={on}
                      // A missing item can only be turned off.
                      disabled={disabled || (missing && !on)}
                      accessibilityLabel={`${name} for ${column.label}`}
                      onValueChange={(next) => onCell(column.id, name, next)}
                    />
                  )}
                </View>
              );
            })}
          </View>
        );
      })}
    </View>
  );

  return (
    <ScrollView horizontal contentContainerStyle={{ flexGrow: 1 }}>
      <View style={{ flexGrow: 1, minWidth: 160 + columns.length * (CELL + 8), gap: 4 }}>
        {header}
        {maxHeight ? <ScrollView style={{ maxHeight }}>{body}</ScrollView> : body}
      </View>
    </ScrollView>
  );
}

/** One MCP switch per agent: the sandbox's MCP servers all on or all off for it (one gateway serves them). */
export function AgentMcpList({
  profiles,
  onChange,
  disabled = false,
  busy = null,
}: {
  profiles: readonly AgentProfile[];
  onChange(agent: string, on: boolean): void;
  disabled?: boolean;
  /** The agent whose change is being applied. */
  busy?: string | null;
}) {
  return (
    <View role="list" accessibilityLabel="MCP per agent" style={{ gap: 10 }}>
      {profiles.map((profile, index) => (
        <ItemRow
          key={profile.id}
          first={index === 0}
          title={agentLabel(profile.id)}
          detail={profile.mcp ? "Gets every MCP server of the sandbox." : "Gets no MCP server."}
          badge={busy === profile.id ? <Badge label="Applying…" tone="primary" /> : <Badge label={profile.mcp ? "MCP on" : "MCP off"} tone={profile.mcp ? "success" : "neutral"} />}
          aside={<Switch value={profile.mcp} disabled={disabled} accessibilityLabel={`MCP for ${agentLabel(profile.id)}`} onValueChange={(on) => onChange(profile.id, on)} />}
        />
      ))}
    </View>
  );
}

/** "Claude: 12 skills, 4 rules, MCP on" per agent, and the note that the repositories' own files still load. */
export function ProfileSummaries({ profiles, note = true }: { profiles: readonly AgentProfile[]; note?: boolean }) {
  return (
    <View accessibilityLabel="Profiles per agent" style={{ gap: 2 }}>
      {profiles.map((profile) => (
        <HelperText key={profile.id}>{profileSummary(profile)}</HelperText>
      ))}
      {note ? <HelperText>{REPOSITORY_FILES_NOTE}</HelperText> : null}
    </View>
  );
}
