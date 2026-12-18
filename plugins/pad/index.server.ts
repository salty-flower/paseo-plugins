import type { PluginServerContext } from "@getpaseo/plugin/server";
import { loadAgentAudio, loadAgentFile, loadAgentImage, sketchFontDataUrl } from "./server/data-source";
import { publishPadEvent, startPadEventStream } from "./server/pad-events";
import { deleteAndTell, startStaleReminders } from "./server/pad-reminder";
import { clearPad, listPads, overrideBinding, readPadSnapshot, recordButtonPress, removeSection } from "./server/pad-store";
import { getsPadTool, isPadToolName, padTool } from "./server/pad-tool";
import {
  createProjectReader,
  readProjectChanges,
  readProjectCommits,
  readProjectEnvironment,
  readProjectEnvironments,
  readProjectPatches,
  readProjectPullRequest,
  readProjectThreads,
} from "./server/project";
import { createWebLookups } from "./server/web/lookups";
// Everything below ../shared/rpc is genui's, copied in at build time from the
// same pin, so pad sections render and load files exactly as chat blocks do.
import { checkSpec } from "./shared/fallback";
import { padBindRpc, padClearedNotice, padClearRpc, padInteractionRpc, padListRpc, padRemovedNotice, padRemoveSectionRpc, padsInWorkspaceRpc } from "./shared/pad";
import {
  checkUiRpc,
  loadAudioRpc,
  loadDataRpc,
  loadImageRpc,
  projectChangesRpc,
  projectCommitsRpc,
  projectEnvironmentRpc,
  projectEnvironmentsRpc,
  projectPatchesRpc,
  projectPullRequestRpc,
  projectThreadsRpc,
  sketchFontRpc,
  webGeocodeRpc,
  webImageRpc,
  webSearchRpc,
  webTileRpc,
} from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  const stopEvents = startPadEventStream(readPadSnapshot);
  const reminders = startStaleReminders();
  // genui's default; its settings screen belongs to genui, not to the pad.
  const web = createWebLookups(
    async () => true,
    () => true,
  );
  const findImage = async (query: string) => {
    const found = await web.search(query);
    return found.ok ? found.image : null;
  };

  server.before("agent.session_open", ({ request }, { paseo }) => {
    reminders.attach(paseo);
    if (!getsPadTool(request)) return;
    return { ...request, tools: [...request.tools, padTool] };
  });

  // The tool only writes this plugin's own files, so it needs no prompt.
  server.on("agent.permission_requested", async ({ agent, request }, { paseo }) => {
    if (!isPadToolName(request.name)) return;
    await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });

  // Open clients poll these, so they also hand the reminder timer its API.
  server.handle(padsInWorkspaceRpc, async ({ workspaceId }, { paseo }) => {
    reminders.attach(paseo);
    return { pads: (await listPads()).filter((pad) => pad.workspaceId === workspaceId).sort((a, b) => a.agentId.localeCompare(b.agentId)) };
  });
  server.handle(padListRpc, async (_input, { paseo }) => {
    reminders.attach(paseo);
    return {
      pads: (await listPads()).map((pad) => ({
        agentId: pad.agentId,
        workspaceId: pad.workspaceId,
        sections: pad.sections.length,
        updatedAt: pad.updatedAt,
      })),
    };
  });
  // The agent hears about a deletion only once it happened, and without waiting
  // for delivery: the user's click already did what it asked.
  server.handle(padClearRpc, async ({ agentId, wake }, { paseo }) => {
    const result = await deleteAndTell(
      paseo,
      agentId,
      wake,
      () => clearPad(agentId),
      () => padClearedNotice,
    );
    return { cleared: result.removed !== null, archived: result.archived };
  });
  server.handle(padRemoveSectionRpc, async ({ agentId, sectionId, wake }, { paseo }) => {
    const result = await deleteAndTell(
      paseo,
      agentId,
      wake,
      () => removeSection(agentId, sectionId),
      (removed) => padRemovedNotice(removed.name),
    );
    return { removed: result.removed !== null, archived: result.archived };
  });
  server.handle(padBindRpc, async ({ agentId, sectionId, binding }) => ({ section: await overrideBinding(agentId, sectionId, binding) }));
  // A press is also kept on the section until the agent rewrites or deletes it,
  // so the agent's next tool reply names what it has not answered.
  server.handle(padInteractionRpc, async (interaction) => {
    publishPadEvent(interaction);
    if (interaction.type === "button.pressed") {
      await recordButtonPress(interaction.agentId, interaction.sectionId, interaction.buttonLabel, interaction.at).catch((error: unknown) => console.error("pad: could not record a press", error));
    }
    return {};
  });

  // genui's renderer calls these through this plugin's own RPC namespace.
  server.handle(loadDataRpc, ({ agentId, path, raw }, { paseo }) => loadAgentFile(paseo, agentId, path, { raw }));
  server.handle(loadImageRpc, ({ agentId, path }, { paseo }) => loadAgentImage(paseo, agentId, path));
  server.handle(loadAudioRpc, ({ agentId, path }, { paseo }) => loadAgentAudio(paseo, agentId, path));
  server.handle(checkUiRpc, ({ agentId, spec }, { paseo }) => checkSpec(spec, (req) => loadAgentFile(paseo, agentId, req.path, req), findImage, createProjectReader(paseo, agentId)));
  server.handle(sketchFontRpc, async () => ({ dataUrl: await sketchFontDataUrl() }));
  server.handle(webImageRpc, ({ url }) => web.image(url));
  server.handle(webSearchRpc, ({ query }) => web.search(query));
  server.handle(webGeocodeRpc, ({ name, near }) => web.geocode(name, near));
  server.handle(webTileRpc, ({ z, x, y }) => web.tile(z, x, y));
  server.handle(projectChangesRpc, ({ agentId, target, paths }, { paseo }) => readProjectChanges(paseo, agentId, target, paths));
  server.handle(projectPatchesRpc, ({ agentId, target, paths }, { paseo }) => readProjectPatches(paseo, agentId, target, paths));
  server.handle(projectCommitsRpc, ({ agentId }, { paseo }) => readProjectCommits(paseo, agentId));
  server.handle(projectPullRequestRpc, ({ agentId }, { paseo }) => readProjectPullRequest(paseo, agentId));
  server.handle(projectThreadsRpc, ({ agentId, ids }, { paseo }) => readProjectThreads(paseo, agentId, ids));
  server.handle(projectEnvironmentsRpc, ({ agentId }, { paseo }) => readProjectEnvironments(paseo, agentId, false));
  server.handle(projectEnvironmentRpc, ({ agentId, environmentId }, { paseo }) => readProjectEnvironment(paseo, agentId, environmentId));

  return async () => {
    reminders.stop();
    await stopEvents();
  };
}
