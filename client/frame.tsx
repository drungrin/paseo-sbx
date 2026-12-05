import {
  Badge,
  Disclosure,
  KitThemeProvider,
  StatusPulse,
  useKitTokens,
  type ThemeColors,
  type Tone,
} from "@drungrin/paseo-ui-kit";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/react-native";
import type { ReactNode } from "react";
import { Platform, Text, View } from "react-native";

export type Theme = PluginHostProps["theme"];

/** Wraps a screen in KitThemeProvider, centers content cleanly on wide viewports, and folds help notes. */
export function Frame({
  title,
  description,
  status,
  actions,
  notes = [],
  compact,
  maxWidth = 960,
  theme,
  children,
}: {
  title: string;
  description?: string | null;
  status?: ReactNode;
  actions?: ReactNode;
  notes?: readonly string[];
  compact: boolean;
  maxWidth?: number;
  theme: Theme;
  children: ReactNode;
}) {
  return (
    <KitThemeProvider colors={theme.colors as ThemeColors}>
      <FrameBody
        title={title}
        description={description}
        status={status}
        actions={actions}
        notes={notes}
        compact={compact}
        maxWidth={maxWidth}
      >
        {children}
      </FrameBody>
    </KitThemeProvider>
  );
}

function FrameBody({
  title,
  description,
  status,
  actions,
  notes,
  compact,
  maxWidth,
  children,
}: {
  title: string;
  description?: string | null;
  status?: ReactNode;
  actions?: ReactNode;
  notes: readonly string[];
  compact: boolean;
  maxWidth: number;
  children: ReactNode;
}) {
  const tokens = useKitTokens();
  return (
    <ScrollView
      style={{ flex: 1, minHeight: 0, backgroundColor: tokens.background }}
      contentContainerStyle={{
        padding: compact ? 16 : 24,
        paddingBottom: 48,
        alignItems: "center",
      }}
      nestedScrollEnabled
    >
      <View style={{ width: "100%", maxWidth, gap: 20 }}>
        <View
          style={{
            flexDirection: compact ? "column" : "row",
            justifyContent: "space-between",
            alignItems: compact ? "flex-start" : "center",
            gap: 12,
          }}
        >
          <View style={{ gap: 4, flex: compact ? 0 : 1, minWidth: 0 }}>
            <Text role="heading" style={{ color: tokens.foreground, fontSize: 22, lineHeight: 28, fontWeight: "700" }}>
              {title}
            </Text>
            {description ? (
              <Text style={{ color: tokens.mutedForeground, fontSize: 13, lineHeight: 19 }}>{description}</Text>
            ) : null}
          </View>
          {status || actions ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {status}
              {actions}
            </View>
          ) : null}
        </View>
        {children}
        {notes.length > 0 ? (
          <Disclosure title="How this works" summary={`${notes.length} notes`}>
            <View style={{ gap: 6 }}>
              {notes.map((note) => (
                <Text key={note} style={{ color: tokens.mutedForeground, fontSize: 12, lineHeight: 18 }}>
                  {note}
                </Text>
              ))}
            </View>
          </Disclosure>
        ) : null}
      </View>
    </ScrollView>
  );
}

/** A compact status badge with an optional pulsing indicator when active/running. */
export function StatusChip({ label, tone, moving = false }: { label: string; tone: Tone; moving?: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      {moving ? <StatusPulse tone={tone} active accessibilityLabel={label} /> : null}
      <Badge label={label} tone={tone} />
    </View>
  );
}

/** Horizontal wrapping row of buttons or badges. */
export function Actions({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>{children}</View>;
}

/** Responsive row that stacks on compact layouts. */
export function ResponsiveRow({ compact, gap = 12, children }: { compact: boolean; gap?: number; children: ReactNode }) {
  return (
    <View style={{ flexDirection: compact ? "column" : "row", gap, alignItems: compact ? "stretch" : "flex-start" }}>
      {children}
    </View>
  );
}

/** Subtle muted helper text. */
export function HelperText({ children, tone }: { children: ReactNode; tone?: Tone }) {
  const tokens = useKitTokens();
  const color = tone ? tokens.tones[tone].text : tokens.mutedForeground;
  return (
    <Text role={tone === "destructive" ? "alert" : undefined} style={{ color, fontSize: 12, lineHeight: 18 }}>
      {children}
    </Text>
  );
}

/** Monospace inline text. */
export function MonoText({ children, muted = false, size = 12 }: { children: ReactNode; muted?: boolean; size?: number }) {
  const tokens = useKitTokens();
  return (
    <Text
      selectable
      style={{
        color: muted ? tokens.mutedForeground : tokens.foreground,
        fontSize: size,
        lineHeight: Math.round(size * 1.45),
        fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
      }}
    >
      {children}
    </Text>
  );
}

/** A clean horizontal divider inside a Card. */
export function Divider() {
  const tokens = useKitTokens();
  return <View style={{ height: 1, backgroundColor: tokens.border }} />;
}

/** A list row inside a Card with a title, optional detail, optional badges, and trailing actions. */
export function ItemRow({
  title,
  detail,
  badge,
  aside,
  first = false,
  monospace = false,
  stacked = false,
}: {
  title: string;
  detail?: ReactNode;
  badge?: ReactNode;
  aside?: ReactNode;
  first?: boolean;
  monospace?: boolean;
  stacked?: boolean;
}) {
  const tokens = useKitTokens();
  return (
    <View
      role="listitem"
      style={{
        flexDirection: stacked ? "column" : "row",
        alignItems: stacked ? "stretch" : "center",
        justifyContent: "space-between",
        gap: stacked ? 8 : 12,
        paddingTop: first ? 0 : 12,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: tokens.border,
      }}
    >
      <View style={{ flex: stacked ? 0 : 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <Text
            selectable
            style={{
              color: tokens.foreground,
              fontSize: monospace ? 13 : 14,
              fontWeight: "600",
              fontFamily: monospace ? (Platform.OS === "ios" ? "Menlo" : "monospace") : undefined,
            }}
          >
            {title}
          </Text>
          {badge}
        </View>
        {typeof detail === "string" ? (
          <Text style={{ color: tokens.mutedForeground, fontSize: 12, lineHeight: 17 }}>{detail}</Text>
        ) : (
          detail ?? null
        )}
      </View>
      {aside ? <Actions>{aside}</Actions> : null}
    </View>
  );
}

/** A numbered step of a guided flow (such as Docker device sign-in). */
export function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  const tokens = useKitTokens();
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View
          style={{
            width: 22,
            height: 22,
            borderRadius: 11,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: tokens.tones.primary.tint,
            borderWidth: 1,
            borderColor: tokens.tones.primary.border,
          }}
        >
          <Text style={{ color: tokens.tones.primary.text, fontSize: 11, fontWeight: "700" }}>{number}</Text>
        </View>
        <Text style={{ color: tokens.foreground, fontSize: 13, fontWeight: "600" }}>{title}</Text>
      </View>
      <View style={{ gap: 8, paddingLeft: 30 }}>{children}</View>
    </View>
  );
}
