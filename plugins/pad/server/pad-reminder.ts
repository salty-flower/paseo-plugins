import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { expiredExplains, nextReminderAt, type Pad, padExplainExpiry, padStaleReminder } from "../shared/pad";
import { claimReminder, listPads, markExplainsReminded } from "./pad-store";

type PaseoApi = PluginHandlerContext["paseo"];

const CHECK_MS = 60_000;

/**
 * Sends the agent a note about its pad. `steer` joins a running turn instead of
 * interrupting it, as pad buttons do. Delivery is best effort: the user's
 * action already happened, so a failed note is logged, not raised.
 */
export function notifyAgent(paseo: PaseoApi, agentId: string, text: string): Promise<boolean> {
  return paseo.agents
    .ref(agentId)
    .send(text, { activeTurnBehavior: "steer" })
    .then(
      () => true,
      (error: unknown) => {
        console.error(`pad: could not notify agent ${agentId}`, error);
        return false;
      },
    );
}

/**
 * Sends one note about expired explain sections, at a quiet moment. A plugin
 * has no agent of its own to send from, and Paseo refuses a queued message
 * without one, so instead of queueing it waits: while the agent is running,
 * this round skips it. Only a note that went out marks the sections; a failed
 * send or a skipped round tries again on the next check. Archived and missing
 * agents are marked without a note, as the stale reminder does.
 */
export async function remindExpiredExplains(paseo: PaseoApi, pad: Pad, now: number = Date.now()): Promise<"sent" | "busy" | "failed" | "gone" | "none"> {
  const due = expiredExplains(pad, now);
  if (due.length === 0) return "none";
  const found = await paseo.agents
    .ref(pad.agentId)
    .refresh()
    .catch(() => null);
  if (!found || found.agent.archivedAt) {
    await markExplainsReminded(pad.agentId, due, now);
    return "gone";
  }
  if (found.agent.status === "running") return "busy";
  if (!(await notifyAgent(paseo, pad.agentId, padExplainExpiry(due, now)))) return "failed";
  await markExplainsReminded(pad.agentId, due, now);
  return "sent";
}

async function isLive(api: PaseoApi, agentId: string): Promise<boolean> {
  const found = await api.agents
    .ref(agentId)
    .refresh()
    .catch(() => null);
  return found !== null && !found.agent.archivedAt;
}

/**
 * Runs a user deletion and tells the agent about it, unless that would wake an
 * archived agent the user was not asked about. With `wake` absent and the
 * agent archived, nothing is deleted and the result says so. `wake: false`
 * deletes without a word to the agent. An agent the daemon cannot find is not
 * archived: it simply misses the note, as before.
 */
export async function deleteAndTell<T>(
  paseo: PaseoApi,
  agentId: string,
  wake: boolean | undefined,
  remove: () => Promise<T | null>,
  notice: (removed: T) => string,
): Promise<{ removed: T | null; archived?: true }> {
  if (wake === undefined) {
    const found = await paseo.agents
      .ref(agentId)
      .refresh()
      .catch(() => null);
    if (found?.agent.archivedAt) return { removed: null, archived: true };
  }
  const removed = await remove();
  if (removed !== null && wake !== false) void notifyAgent(paseo, agentId, notice(removed));
  return { removed };
}

/**
 * Reminds an agent once when its board has gone an hour without a write; the
 * next reminder waits for the agent's next write or the snooze it asked for.
 * Explain sections past their shelf life get one low-priority note, sent
 * between the agent's turns (remindExpiredExplains); nothing is deleted.
 * Archived and deleted agents are skipped, but still claimed, so each costs
 * one lookup per quiet stretch.
 *
 * Paseo hands a plugin its daemon API only inside a hook or handler call.
 * The plugin process creates that API once and passes the same object to
 * every call, so the timer keeps the first one it is given and waits until then.
 */
export function startStaleReminders(): { attach(paseo: PaseoApi): void; stop(): void } {
  let paseo: PaseoApi | null = null;
  let running = false;

  const check = async (api: PaseoApi) => {
    const now = Date.now();
    for (const candidate of await listPads()) {
      await remindExpiredExplains(api, candidate, now);
      const due = nextReminderAt(candidate);
      if (due === null || due > now) continue;
      const pad = await claimReminder(candidate.agentId, now);
      if (!pad || !(await isLive(api, pad.agentId))) continue;
      await notifyAgent(api, pad.agentId, padStaleReminder(pad, now));
    }
  };

  const tick = () => {
    if (!paseo || running) return;
    running = true;
    check(paseo)
      .catch((error: unknown) => console.error("pad: stale-pad check failed", error))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, CHECK_MS);

  return {
    attach(api) {
      if (paseo) return;
      paseo = api;
      tick();
    },
    stop() {
      clearInterval(timer);
      paseo = null;
    },
  };
}
