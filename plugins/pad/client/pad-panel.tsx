import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginButtonContentProps, type PluginWorkspacePanelProps, useAgent, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useCallback, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  age,
  boardSections,
  COMMENT_LABEL,
  explainSections,
  type Pad,
  type PadSection,
  padAnsweredRpc,
  padClearRpc,
  padComment,
  padInteractionRpc,
  padRefreshRequest,
  padRemoveSectionRpc,
  padReply,
  padsInWorkspaceRpc,
  REFRESH_LABEL,
  sectionId,
} from "../shared/pad";
// genui's renderer, copied in at build time from the same pin.
import { AppBlockView, SpecBlockView } from "./live-ui";
import { trackAnswers } from "./pad-answer";
import { BindingChip } from "./pad-binding";
import { PadButtonContext } from "./pad-buttons";
import { usePadClock } from "./pad-clock";
import { sharePadDwell } from "./pad-dwell";
import { usePadVisibility } from "./pad-visibility";
import type { UiRuntime } from "./runtime";
import { openWorkspaceFile } from "./web";

const POLL_MS = 3000;
/** Narrower than this, the board and the explain column share the width as tabs. */
const TWO_COLUMNS_MIN_WIDTH = 820;

interface Shared {
  hostId: string;
  workspaceId: string;
  theme: PluginTheme;
  compact: boolean;
  platform: "ios" | "android" | "web";
  playAudio: UiRuntime["playAudio"];
  viewport?: RefObject<View | null>;
  /** The clock ages read, from usePadClock. */
  now: number;
}

function Section({ agentId, section, theme, compact, platform, playAudio, hostId, workspaceId, viewport, now }: Shared & { agentId: string; section: PadSection }) {
  const paseo = usePaseo();
  const toast = useToast();
  const interaction = useRpc(padInteractionRpc);
  const removeSection = useRpc(padRemoveSectionRpc);
  const queryClient = useQueryClient();
  const id = sectionId(section);
  const sectionKey = useMemo(() => ({ agentId, workspaceId, sectionId: id }), [agentId, workspaceId, id]);
  const timeZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);
  const reportView = useCallback(
    (viewing: boolean, dwellMs?: number) => {
      void interaction({
        ...sectionKey,
        type: "section.viewed",
        at: new Date().toISOString(),
        timeZone,
        dwellMs,
        viewing,
      }).catch(() => undefined);
    },
    [interaction, sectionKey, timeZone],
  );
  const answered = useRpc(padAnsweredRpc);
  const answers = useMemo(() => trackAnswers((label) => void answered({ ...sectionKey, label, at: new Date().toISOString() }).catch(() => undefined)), [answered, sectionKey]);
  const reportButton = useCallback(
    (buttonLabel: string) => {
      answers.pressed(buttonLabel);
      void interaction({
        ...sectionKey,
        type: "button.pressed",
        at: new Date().toISOString(),
        timeZone,
        buttonLabel,
      }).catch(() => undefined);
    },
    [interaction, sectionKey, timeZone, answers],
  );
  const reportSurface = useMemo(() => sharePadDwell(JSON.stringify([hostId, agentId, id]), reportView), [hostId, agentId, id, reportView]);
  const ref = usePadVisibility(viewport, reportSurface);
  // genui marks a card answered only after `send` resolves, and the daemon
  // round trip made a press feel unacknowledged. Resolve at once, so the card
  // shows the answer on press, and report delivery with a toast instead.
  // `steer` joins a running turn: the daemon's default interrupts it, which
  // would cut a router off mid-orchestration.
  const send = useCallback(
    async (text: string) => {
      paseo.agents
        .ref(agentId)
        .send(padReply(section.name, text), { activeTurnBehavior: "steer" })
        .then(
          () => {
            answers.delivered();
            toast.show("Sent to the agent", { variant: "success" });
          },
          (error: unknown) => toast.error(`Not sent: ${error instanceof Error ? error.message : String(error)}`),
        );
    },
    [paseo, toast, agentId, section.name, answers],
  );
  const requestRefresh = useCallback(() => {
    reportButton(REFRESH_LABEL);
    paseo.agents
      .ref(agentId)
      .send(padRefreshRequest(section.name), { activeTurnBehavior: "steer" })
      .then(
        () => {
          answers.delivered(REFRESH_LABEL);
          toast.show("Asked the agent to refresh this section", { variant: "success" });
        },
        (error: unknown) => toast.error(`Not sent: ${error instanceof Error ? error.message : String(error)}`),
      );
  }, [paseo, toast, agentId, section.name, reportButton, answers]);
  const [commenting, setCommenting] = useState(false);
  const sendComment = useCallback(
    async (text: string) => {
      reportButton(COMMENT_LABEL);
      try {
        await paseo.agents.ref(agentId).send(padComment(section.name, text), { activeTurnBehavior: "steer" });
        answers.delivered(COMMENT_LABEL);
        toast.show("Comment sent to the agent", { variant: "success" });
        setCommenting(false);
      } catch (error) {
        toast.error(`Not sent: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [paseo, toast, agentId, section.name, reportButton, answers],
  );
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };
  const [asking, setAsking] = useState(false);
  // `wake` is absent on the first press; an archived agent sends us back here to ask.
  const remove = async (wake?: boolean) => {
    try {
      const result = await removeSection({ agentId, sectionId: id, wake });
      if (result.archived) return setAsking(true);
      setAsking(false);
      await queryClient.invalidateQueries({ queryKey: ["pad", workspaceId] });
    } catch (error) {
      toast.error(`Not cleared: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  // A rewrite starts fresh: old input state and a recorded answer belong to the
  // old card. LiveUi reads both in useState initializers, so the key remounts it.
  const stateKey = `paseo.pad:${agentId}:${section.name}:${section.updatedAt}`;
  const action = section.kind === "action";
  return (
    <View ref={ref} collapsable={false} style={[{ gap: 6 }, action ? { borderLeftWidth: 3, borderLeftColor: theme.colors.accent, paddingLeft: 10 } : null]}>
      {/* On a narrow pad the controls wrap below the name as one group, so the
          name and age keep at least 200px and may take two lines. */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", columnGap: 6, rowGap: 4 }}>
        <Text style={{ ...muted, flexGrow: 1, flexShrink: 1, flexBasis: 200, minWidth: 0 }} numberOfLines={2}>
          <Text style={action ? { color: theme.colors.accent, fontWeight: "600" } : null}>{section.name}</Text> · {age(section.updatedAt, now)}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, maxWidth: "100%" }}>
          {section.lastButtonPress ? (
            <Text
              accessibilityLabel={`You answered with ${section.lastButtonPress.label}; the agent has not updated this section yet`}
              style={{ color: theme.colors.statusWarning, fontSize: 11 }}
              numberOfLines={1}
            >
              answered
            </Text>
          ) : null}
          <BindingChip agentId={agentId} section={section} hostId={hostId} workspaceId={workspaceId} theme={theme} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Comment on the section ${section.name}`}
            accessibilityState={{ expanded: commenting }}
            hitSlop={6}
            style={{ paddingHorizontal: 4 }}
            onPress={() => setCommenting(!commenting)}
          >
            <Icon name="MessageSquare" size={12} color={commenting ? theme.colors.foreground : theme.colors.foregroundMuted} />
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={`Ask the agent to refresh the section ${section.name}`} hitSlop={6} style={{ paddingHorizontal: 4 }} onPress={requestRefresh}>
            <Text style={muted}>↻</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={`Clear the section ${section.name}`} hitSlop={6} style={{ paddingHorizontal: 4 }} onPress={() => void remove()}>
            <Text style={muted}>✕</Text>
          </Pressable>
        </View>
        {asking ? <WakeConfirm what={`the section "${section.name}"`} theme={theme} onChoose={(wake) => void remove(wake)} onCancel={() => setAsking(false)} /> : null}
      </View>
      {commenting ? <CommentBox section={section.name} theme={theme} onSend={sendComment} onCancel={() => setCommenting(false)} /> : null}
      {section.format === "app" ? (
        <AppBlockView key={stateKey} html={section.ui} complete theme={theme} />
      ) : (
        <PadButtonContext.Provider value={reportButton}>
          <SpecBlockView
            key={stateKey}
            code={section.ui}
            complete
            stateKey={stateKey}
            scope={{ agentId }}
            send={send}
            openFile={platform === "web" ? openWorkspaceFile : null}
            playAudio={playAudio}
            theme={theme}
            compact={compact}
            platform={platform}
          />
        </PadButtonContext.Provider>
      )}
    </View>
  );
}

/**
 * Asked when the user deletes from an archived agent's pad: telling the agent
 * about the deletion wakes it, which the user may not want.
 */
function WakeConfirm({ what, theme, onChoose, onCancel }: { what: string; theme: PluginTheme; onChoose: (wake: boolean) => void; onCancel: () => void }) {
  const button = { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border };
  return (
    <Modal title="This agent is archived" open onOpenChange={(open) => !open && onCancel()}>
      <Modal.Content contentContainerStyle={{ gap: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
          Pad tells the agent when you delete {what}, and a message wakes an archived agent. Delete without telling it, or wake it so it knows?
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
          <Pressable accessibilityRole="button" onPress={onCancel} style={button}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>Cancel</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => onChoose(true)} style={button}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12.5 }}>Delete and wake the agent</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => onChoose(false)} style={[button, { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent }]}>
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12.5 }}>Delete quietly</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

/**
 * A comment on one section, sent like a button: the agent hears
 * `[pad: <section>] <text>`, so the user never copies the heading.
 */
function CommentBox({ section, theme, onSend, onCancel }: { section: string; theme: PluginTheme; onSend: (text: string) => Promise<void>; onCancel: () => void }) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const empty = draft.trim() === "";
  const button = { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border };
  const submit = async () => {
    if (empty || sending) return;
    setSending(true);
    await onSend(draft);
    setSending(false);
  };
  return (
    <View style={{ gap: 6 }}>
      <TextInput
        accessibilityLabel={`Comment on ${section}`}
        placeholder={`Comment on "${section}"…`}
        placeholderTextColor={theme.colors.foregroundMuted}
        value={draft}
        onChangeText={setDraft}
        multiline
        autoFocus
        maxLength={4000}
        style={{
          minHeight: 56,
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: StyleSheet.hairlineWidth,
          borderRadius: 6,
          padding: 8,
          fontSize: 13,
        }}
      />
      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Pressable accessibilityRole="button" onPress={onCancel} style={button}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>Cancel</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: empty || sending }}
          disabled={empty || sending}
          onPress={() => void submit()}
          style={[button, { backgroundColor: empty ? "transparent" : theme.colors.accent, borderColor: empty ? theme.colors.border : theme.colors.accent }]}
        >
          <Text style={{ color: empty ? theme.colors.foregroundMuted : theme.colors.accentForeground, fontSize: 12.5 }}>{sending ? "Sending…" : "Send to agent"}</Text>
        </Pressable>
      </View>
    </View>
  );
}

type Area = "board" | "explain";

function AgentPad({ pad, onExpand, ...shared }: Shared & { pad: Pad; onExpand?: () => void }) {
  const { theme } = shared;
  const [width, setWidth] = useState(0);
  const [picked, setPicked] = useState<Area | null>(null);
  const board = boardSections(pad);
  const explain = explainSections(pad);
  const title = useAgent(pad.agentId, (agent) => agent.title);
  const clearPad = useRpc(padClearRpc);
  const queryClient = useQueryClient();
  const reminder = reminderNote(pad, shared.now);
  const [asking, setAsking] = useState(false);
  const toast = useToast();
  const clear = async (wake?: boolean) => {
    try {
      const result = await clearPad({ agentId: pad.agentId, wake });
      if (result.archived) return setAsking(true);
      setAsking(false);
      await queryClient.invalidateQueries({ queryKey: ["pad", shared.workspaceId] });
    } catch (error) {
      toast.error(`Not cleared: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const styles = useMemo(
    () =>
      StyleSheet.create({
        header: { flexDirection: "row", alignItems: "center", gap: 8 },
        column: { flex: 1, minWidth: 0, gap: shared.compact ? 16 : 20 },
        heading: { color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.6, textTransform: "uppercase" },
        tabs: { flexDirection: "row", gap: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border },
        tab: { paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: 2, borderBottomColor: "transparent", marginBottom: -StyleSheet.hairlineWidth },
        tabOn: { borderBottomColor: theme.colors.accent },
        title: { flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 15, fontWeight: "600" },
        muted: { color: theme.colors.foregroundMuted, fontSize: 12.5 },
        action: {
          paddingHorizontal: 10,
          paddingVertical: 4,
          borderRadius: 6,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
      }),
    [theme, shared.compact],
  );
  // The popover is narrow by design, so it always uses tabs; the panel splits
  // into two columns once it is wide enough for both.
  const twoColumns = !onExpand && !shared.compact && width >= TWO_COLUMNS_MIN_WIDTH;
  const area: Area = picked ?? (board.length === 0 ? "explain" : "board");
  const sectionList = (sections: PadSection[]) => sections.map((section) => <Section key={sectionId(section)} agentId={pad.agentId} section={section} {...shared} />);
  return (
    <View style={{ gap: shared.compact ? 16 : 20 }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={1}>
          {title ?? pad.agentId}
        </Text>
        <Text style={styles.muted}>updated {age(pad.updatedAt, shared.now)} ago</Text>
        {reminder ? <Text style={styles.muted}>· {reminder}</Text> : null}
        {onExpand ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Open the pad as a full panel" style={styles.action} onPress={onExpand}>
            <Text style={styles.muted}>Expand</Text>
          </Pressable>
        ) : null}
        <Pressable accessibilityRole="button" accessibilityLabel={`Clear the pad of ${title ?? pad.agentId}`} style={styles.action} onPress={() => void clear()}>
          <Text style={styles.muted}>Clear</Text>
        </Pressable>
        {asking ? <WakeConfirm what="the whole pad" theme={theme} onChoose={(wake) => void clear(wake)} onCancel={() => setAsking(false)} /> : null}
      </View>
      {explain.length === 0 ? (
        sectionList(board)
      ) : twoColumns ? (
        <View style={{ flexDirection: "row", gap: 24, alignItems: "flex-start" }}>
          <View style={styles.column}>
            <Text style={styles.heading}>Board ({board.length})</Text>
            {board.length === 0 ? <Text style={styles.muted}>Nothing on the board.</Text> : sectionList(board)}
          </View>
          <View style={[styles.column, { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: theme.colors.border, paddingLeft: 24 }]}>
            <Text style={styles.heading}>Explain ({explain.length})</Text>
            {sectionList(explain)}
          </View>
        </View>
      ) : (
        <>
          <View style={styles.tabs} accessibilityRole="tablist">
            {(["board", "explain"] as const).map((tab) => (
              <Pressable key={tab} accessibilityRole="tab" accessibilityState={{ selected: area === tab }} onPress={() => setPicked(tab)} style={[styles.tab, area === tab ? styles.tabOn : null]}>
                <Text style={{ color: area === tab ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 12.5, fontWeight: area === tab ? "600" : "400" }}>
                  {tab === "board" ? `Board (${board.length})` : `Explain (${explain.length})`}
                </Text>
              </Pressable>
            ))}
          </View>
          {area === "board" && board.length === 0 ? <Text style={styles.muted}>Nothing on the board.</Text> : sectionList(area === "board" ? board : explain)}
        </>
      )}
    </View>
  );
}

/** What the agent did with the stale-pad reminder, when it held it off. */
function reminderNote(pad: Pad, now: number): string | null {
  if (pad.reminder?.dismissed) return "reminders dismissed";
  const until = pad.reminder?.snoozedUntil;
  if (!until || Date.parse(until) <= now) return null;
  return `reminders snoozed ${age(new Date(now).toISOString(), Date.parse(until))}`;
}

function usePadsInWorkspace(workspaceId: string) {
  const padsInWorkspace = useRpc(padsInWorkspaceRpc);
  return useQuery({
    queryKey: ["pad", workspaceId],
    queryFn: () => padsInWorkspace({ workspaceId }),
    refetchInterval: POLL_MS,
  });
}

// The composer pill opens this popover instead of the panel, so the pad shows
// in place; Paseo hands the popover the pill's own workspace and agent. On
// desktop the popover has a fixed width, so the content takes that width
// instead of setting its own, and Expand opens the full panel. Paseo 0.20 draws
// plugin popovers with no inner padding, so the content keeps its own.
export function PadPopover(props: PluginButtonContentProps & { playAudio: UiRuntime["playAudio"]; onExpand: () => void }) {
  const { theme, layout, host, workspaceId, playAudio, onExpand } = props;
  const agentId = props.context === "agent" ? props.agentId : null;
  const query = usePadsInWorkspace(workspaceId);
  const pad = query.data?.pads.find((entry) => entry.agentId === agentId) ?? null;
  const root = useRef<View>(null);
  const { now, wake } = usePadClock(root, query.refetch);
  return (
    <View ref={root} collapsable={false} onPointerEnter={wake} style={{ gap: 16, padding: 12, alignSelf: "stretch", minWidth: 0 }}>
      {query.isError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12.5 }}>{query.error instanceof Error ? query.error.message : String(query.error)}</Text> : null}
      {query.isSuccess && !pad ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>This agent has no pad.</Text> : null}
      {pad ? (
        <AgentPad pad={pad} hostId={host.id} workspaceId={workspaceId} onExpand={onExpand} now={now} theme={theme} compact={layout.compact} platform={layout.platform} playAudio={playAudio} />
      ) : null}
    </View>
  );
}

// A workspace panel, not an agent panel: Paseo opens a panel from the tab menu
// and the Explorer only when its context is "workspace", and a router's pad
// belongs to the workspace it runs in anyway.
export function PadPanel({ theme, layout, host, workspaceId, playAudio }: PluginWorkspacePanelProps & { playAudio: UiRuntime["playAudio"] }) {
  const query = usePadsInWorkspace(workspaceId);
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12.5 };
  const pads = query.data?.pads ?? [];
  const viewport = useRef<View>(null);
  const { now, wake } = usePadClock(viewport, query.refetch);
  return (
    <View ref={viewport} collapsable={false} onPointerEnter={wake} style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 20, gap: layout.compact ? 24 : 32 }}>
        {query.isError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12.5 }}>{query.error instanceof Error ? query.error.message : String(query.error)}</Text> : null}
        {query.isSuccess && pads.length === 0 ? <Text style={muted}>No pad in this workspace yet. Ask its router agent to keep its status on the pad with the `pad` tool.</Text> : null}
        {pads.map((pad) => (
          <AgentPad
            key={pad.agentId}
            pad={pad}
            hostId={host.id}
            workspaceId={workspaceId}
            theme={theme}
            compact={layout.compact}
            platform={layout.platform}
            playAudio={playAudio}
            viewport={viewport}
            now={now}
          />
        ))}
      </ScrollView>
    </View>
  );
}
