import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { sharePadDwell, trackDwell } from "../plugins/pad/client/pad-dwell.ts";

const root = await mkdtemp(path.join(os.tmpdir(), "paseo-pad-test-"));
process.env.PASEO_HOME = root;
after(() => rm(root, { recursive: true, force: true }));

// Paseo's bundler resolves the extensionless TypeScript imports in a plugin.
// Node's test runner needs the same resolution for these plain .ts modules.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes("/plugins/pad/") && specifier.startsWith(".") && !path.extname(specifier)) {
      try {
        return next(`${specifier}.ts`, context);
      } catch (error) {
        if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
        return next(`${specifier}/index.ts`, context);
      }
    }
    return next(specifier, context);
  },
});
const { EXPLAIN_TTL_HOURS, STALE_AFTER_MS, expiredExplains, nextReminderAt, padComment, padEventSchema, padInteractionRpc, padStaleReminder, sectionId } = await import("../plugins/pad/shared/pad.ts");
const { claimReminder, clearPad, overrideBinding, putSection, readPad, readPadSnapshot, recordButtonPress, removeSection, snoozeReminder } = await import("../plugins/pad/server/pad-store.ts");
const { lintSection } = await import("../plugins/pad/server/pad-lint.ts");
const { deleteAndTell, remindExpiredExplains } = await import("../plugins/pad/server/pad-reminder.ts");
const { trackAnswers } = await import("../plugins/pad/client/pad-answer.ts");
const { specProblems } = await import("../plugins/pad/shared/fallback.ts");
const { padRoot, publishPadEvent, startPadEventStream } = await import("../plugins/pad/server/pad-events.ts");
const { getsPadTool, isPadToolName, padTool } = await import("../plugins/pad/server/pad-tool.ts");
const { padButtonLabels } = await import("../plugins/pad/client/pad-button-labels.ts");
const { decisionMessage, readDecision } = await import("../plugins/pad/shared/core/decisions.ts");
const { fixAllMessage, fixThisMessage, readFindings } = await import("../plugins/pad/shared/core/findings.ts");
const { parseListRows } = await import("../plugins/pad/shared/logic/explain-logic.ts");
hook.deregister();

const routerBinding = { workspaceId: "workspace-a", ref: " issues:OPS-42 ", label: "Original" };
const userBinding = { ...routerBinding, workspaceId: "workspace-b", label: "Corrected" };

test("built-in action IDs use the pressed button's label", () => {
  const send = (text) => [{ kind: "action", type: "send", text }];
  const prompts = padButtonLabels("FollowUps", { prompts: ["Review tests", "Review docs"] });
  assert.equal(prompts.buttonId(send("Review tests")), "Review tests");
  assert.equal(prompts.buttonId(send("Review docs")), "Review docs");
  assert.equal(padButtonLabels("Plan", { submit: "Start rollout" }).buttonId(send("Approve steps 1–3")), "Start rollout");
  assert.equal(padButtonLabels("Plan", {}).buttonId(send("Approve steps 1–3")), "Approve plan");
  assert.equal(padButtonLabels("Form", { submit: "Save answers" }).buttonId(send("Private answer")), "Save answers");
  assert.equal(padButtonLabels("Other", { label: "Something else" }).buttonId(send("Private reply")), "Send");
  assert.equal(padButtonLabels("Button", {}).buttonId(send("Unlabeled action")), "Button");
  assert.equal(padButtonLabels("Button", { label: "Retry" }).buttonId(send("Detailed instructions")), "Retry");

  const options = [
    { name: "Local", scores: [4] },
    { name: "Remote", scores: [3] },
  ];
  const criteria = ["Speed"];
  const { model } = readDecision(options, criteria);
  const decision = padButtonLabels("Decision", { options, criteria });
  assert.equal(decision.buttonId(send(decisionMessage(model, 0, [1]))), "Go with Local");
  assert.equal(decision.buttonId(send(decisionMessage(model, 1, [2]))), "Go with Remote");

  const items = [
    { severity: "high", title: "First issue" },
    { severity: "low", title: "Second issue" },
  ];
  const { report } = readFindings(items);
  const findings = padButtonLabels("Findings", { items });
  assert.equal(findings.buttonId(send(fixAllMessage(report.findings, report.scale))), "Fix all");
  assert.equal(findings.buttonId(send(fixThisMessage(report.findings[0]))), "Fix this");
});

test("List reports each row's label even when rows reuse the same action", () => {
  const action = { kind: "action", type: "send", text: "Continue" };
  const items = [
    { title: "First row", action },
    { label: "Second row", action: [action] },
  ];
  const list = padButtonLabels("List", { items });
  const rows = parseListRows(list.props.items);
  assert.deepEqual(list.props.items, items);
  assert.notEqual(rows[0].actions[0], rows[1].actions[0]);
  assert.deepEqual(
    rows.map((row) => list.buttonId(row.actions)),
    ["First row", "Second row"],
  );
});

test("the router tool accepts both write forms and returns the effective binding on read", async () => {
  const context = { agent: { id: "tool", workspaceId: "router" } };
  const call = (input) => padTool.execute(padTool.input.parse({ section: "Workstream", kind: "status", ...input }), context);
  const section = 'root = Text("Working")';
  assert.match((await call({ ui: section })).text, /^Saved/);
  assert.match((await call({ ui: section, binding: routerBinding })).text, /^Saved/);
  const { sections } = await readPad("tool");
  await overrideBinding("tool", sectionId(sections[0]), userBinding);
  const read = await call({});
  assert.ok(read.text.startsWith(section));
  assert.ok(read.text.includes(`Binding (user override): ${JSON.stringify(userBinding)}`));
});

test("legacy pad sections survive binding-free writes and keep their identity", async () => {
  const section = { name: "Workstream", ui: 'root = Text("old")', updatedAt: "2026-11-01T00:00:00.000Z" };
  await mkdir(padRoot, { recursive: true });
  await writeFile(path.join(padRoot, "legacy.json"), JSON.stringify({ agentId: "legacy", workspaceId: "router", sections: [section], updatedAt: section.updatedAt }));
  const before = (await readPad("legacy")).sections[0];
  const { sections } = await putSection("legacy", "router", section.name, 'root = Text("new")');
  assert.equal(sectionId(sections[0]), sectionId(before));
  assert.equal(sections[0].ui, 'root = Text("new")');
  assert.equal(sections[0].binding, undefined);
});

test("corrections survive concurrent writes, matches, and reads from disk", async () => {
  const { sections } = await putSection("sticky", "router", "Workstream", "before", routerBinding);
  const originalId = sectionId(sections[0]);
  await putSection("sticky", "router", "Workstream", "two-argument write");
  assert.deepEqual((await readPad("sticky")).sections[0].binding, routerBinding);
  await Promise.all([overrideBinding("sticky", originalId, userBinding), putSection("sticky", "router", "Workstream", "concurrent", routerBinding)]);
  await putSection("sticky", "router", "Workstream", "acknowledged", userBinding);
  await putSection("sticky", "router", "Workstream", "conflict", routerBinding);
  const persisted = (await readPad("sticky")).sections[0];
  assert.deepEqual(persisted.binding, userBinding);
  assert.equal(persisted.userOverride, true);
  assert.equal(persisted.ui, "conflict");
  assert.equal(sectionId(persisted), originalId);

  const partial = await overrideBinding("sticky", originalId, { label: "Unassigned" });
  assert.equal(sectionId(partial), originalId);
  await putSection("sticky", "router", "Workstream", null);
  const recreated = (await putSection("sticky", "router", "Workstream", "recreated", routerBinding)).sections[0];
  assert.notEqual(sectionId(recreated), originalId);
  await assert.rejects(overrideBinding("sticky", originalId, userBinding), /no longer available/);
  assert.deepEqual(recreated.binding, routerBinding);
  assert.equal(recreated.userOverride, undefined);
});

test("a subscriber receives snapshot bindings, pad coverage, then live events", { skip: process.platform === "win32", timeout: 5000 }, async (t) => {
  const { sections } = await putSection("stream", "router", "Workstream", "content", routerBinding);
  const id = sectionId(sections[0]);
  const unbound = await putSection("stream", "router", "Unbound", "content");
  const unboundId = sectionId(unbound.sections[1]);
  const corrupt = path.join(padRoot, "unreadable.json");
  await writeFile(corrupt, "{broken JSON");
  t.after(() => rm(corrupt));
  const deleted = await putSection("deleted", "router", "Gone", "content", routerBinding);
  assert.equal((await removeSection("deleted", sectionId(deleted.sections[0])))?.name, "Gone");

  const scanFinished = Promise.withResolvers();
  const sendSnapshot = Promise.withResolvers();
  const stop = startPadEventStream(async () => {
    const results = await readPadSnapshot();
    scanFinished.resolve();
    await sendSnapshot.promise;
    return results;
  });
  t.after(stop);
  const endpoint = path.join(padRoot, "events", "v1.sock");
  const socket = await connect(endpoint);
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const nextWireEvent = async () => JSON.parse((await lines.next()).value);
  const next = async () => padEventSchema.parse(await nextWireEvent());
  await scanFinished.promise;
  await overrideBinding("stream", id, userBinding);
  sendSnapshot.resolve();

  const bindings = [];
  let complete = await next();
  while (complete.type === "section.bound") {
    assert.equal(complete.snapshot, true);
    bindings.push(complete);
    complete = await next();
  }
  const streamBindings = bindings.filter((event) => event.agentId === "stream");
  assert.equal(streamBindings.length, 1);
  const [snapshot] = streamBindings;
  assert.equal(snapshot.snapshot, true);
  assert.equal(snapshot.v, 1);
  assert.equal(snapshot.type, "section.bound");
  assert.equal(snapshot.agentId, "stream");
  assert.equal(snapshot.sectionId, id);
  assert.equal(snapshot.workspaceId, "router");
  assert.deepEqual(snapshot.binding, routerBinding);
  assert.equal(snapshot.userOverride, false);
  assert.equal(complete.type, "snapshot.complete");
  assert.equal(complete.at, snapshot.at);
  const covered = new Map(complete.pads.map((pad) => [pad.agentId, pad]));
  assert.deepEqual(covered.get("stream"), { agentId: "stream", workspaceId: "router", complete: true, sectionIds: [id, unboundId] });
  assert.deepEqual(covered.get("unreadable"), { agentId: "unreadable", complete: false });
  assert.equal(covered.has("deleted"), false);
  assert.equal(
    bindings.some((event) => event.agentId === "unreadable" || event.agentId === "deleted"),
    false,
  );

  await putSection("stream", "router", "Workstream", "same binding", userBinding);
  await putSection("stream", "router", "Workstream", "conflict", routerBinding);
  const corrected = await next();
  assert.equal(corrected.type, "section.bound");
  assert.equal(corrected.snapshot, undefined);
  assert.deepEqual(corrected.binding, userBinding);
  assert.equal(corrected.userOverride, true);

  const second = await putSection("stream", "router", "Other workstream", "content", routerBinding);
  const otherId = sectionId(second.sections[2]);
  assert.equal((await next()).sectionId, otherId);
  await putSection("stream", "new-router", "Workstream", "content after move");
  const moved = [await next(), await next()];
  assert.deepEqual(
    moved.map((event) => [event.type, event.sectionId, event.workspaceId, event.binding, event.userOverride]),
    [
      ["section.bound", id, "new-router", userBinding, true],
      ["section.bound", otherId, "new-router", routerBinding, false],
    ],
  );
  await putSection("stream", "new-router", "Other workstream", "unchanged binding");

  const context = { agentId: "stream", workspaceId: "new-router", sectionId: id, at: "2026-11-01T12:00:00.000Z", timeZone: "UTC" };
  const activity = [
    { ...context, type: "section.viewed", viewing: true },
    { ...context, type: "button.pressed", buttonLabel: "Continue" },
    { ...context, type: "section.viewed", viewing: false, dwellMs: 1250 },
  ];
  for (const event of activity) publishPadEvent(padInteractionRpc.input.parse(event));
  for (const event of activity) {
    const { id: eventId, v, ...received } = await next();
    assert.equal(v, 1);
    assert.match(eventId, /^[0-9a-f-]+$/);
    assert.deepEqual(received, event);
  }
  await overrideBinding("stream", id, {});
  const clearedBinding = await next();
  assert.equal(clearedBinding.type, "section.bound");
  assert.equal(clearedBinding.sectionId, id);
  assert.deepEqual(clearedBinding.binding, {});
  assert.equal(clearedBinding.userOverride, true);

  const assertRemoval = async (sectionId) => {
    const raw = await nextWireEvent();
    assert.deepEqual(padEventSchema.parse(raw), raw);
    const { v, id: eventId, at, timeZone, ...removed } = raw;
    assert.equal(v, 1);
    assert.match(eventId, /^[0-9a-f-]+$/);
    assert.ok(at && timeZone);
    assert.deepEqual(removed, { type: "section.removed", agentId: "stream", workspaceId: "new-router", sectionId });
  };
  const toolInput = padTool.input.parse({ section: "Other workstream", ui: "" });
  const toolResult = await padTool.execute(toolInput, { agent: { id: "stream", workspaceId: "new-router" } });
  assert.match(toolResult.text, /^Deleted/);
  await assertRemoval(otherId);
  assert.equal((await removeSection("stream", id))?.name, "Workstream");
  await assertRemoval(id);
  assert.equal(await removeSection("stream", id), null);
  const extra = await putSection("stream", "new-router", "Another unbound section", "content");
  await clearPad("stream");
  await assertRemoval(unboundId);
  await assertRemoval(sectionId(extra.sections[1]));
});

test("empty and failed pad scans produce different socket results", { skip: process.platform === "win32", timeout: 5000 }, async (t) => {
  const emptyRoot = path.join(root, "empty-scan");
  const failedRoot = path.join(root, "failed-scan");
  const stopEmpty = startPadEventStream(async () => [], emptyRoot);
  const stopFailed = startPadEventStream(async () => {
    throw new Error("Cannot enumerate pads");
  }, failedRoot);
  t.after(stopEmpty);
  t.after(stopFailed);

  const emptySocket = await connect(path.join(emptyRoot, "events", "v1.sock"));
  t.after(() => emptySocket.destroy());
  const emptyLines = createInterface({ input: emptySocket })[Symbol.asyncIterator]();
  const complete = padEventSchema.parse(JSON.parse((await emptyLines.next()).value));
  assert.equal(complete.type, "snapshot.complete");
  assert.deepEqual(complete.pads, []);

  const failedSocket = await connect(path.join(failedRoot, "events", "v1.sock"));
  t.after(() => failedSocket.destroy());
  const failedLines = createInterface({ input: failedSocket })[Symbol.asyncIterator]();
  assert.equal((await failedLines.next()).done, true);
});

async function connect(endpoint) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = createConnection(endpoint, () => {
          socket.off("error", reject);
          resolve(socket);
        });
        socket.once("error", reject);
      });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await sleep(10);
    }
  }
  throw new Error("Pad event socket did not start");
}

test("dwell requires continuous visible time and emits a single matched end", async () => {
  let visible = true;
  const edges = [];
  const dwell = trackDwell(
    (viewing) => edges.push(viewing),
    () => visible,
  );
  dwell(true);
  dwell(false);
  dwell(true);
  visible = false;
  await sleep(550);
  assert.deepEqual(edges, []);

  visible = true;
  dwell(true);
  dwell(true);
  await sleep(550);
  assert.deepEqual(edges, [true]);
  visible = false;
  dwell(false);
  dwell(false);
  assert.deepEqual(edges, [true, false]);
});

test("overlapping surfaces emit one dwell for the same section", async () => {
  const edges = [];
  const report = (viewing, dwellMs) => edges.push({ viewing, dwellMs });
  const panel = sharePadDwell("workstream", report);
  const popover = sharePadDwell("workstream", report);
  panel(true);
  popover(true);
  panel(false);
  assert.deepEqual(edges, [{ viewing: true, dwellMs: undefined }]);
  await sleep(10);
  popover(false);
  assert.equal(edges[1].viewing, false);
  assert.ok(edges[1].dwellMs > 0);
});

test("top-level agents and handoffs get the pad tool, other delegated agents do not", () => {
  const child = { "paseo.parent-agent-id": "router" };
  assert.equal(getsPadTool({ labels: {}, title: null }), true);
  assert.equal(getsPadTool({ labels: child, title: "Fix the flaky test" }), false);
  assert.equal(getsPadTool({ labels: child, title: null }), false);
  assert.equal(getsPadTool({ labels: child, title: "[Handoff] Ship the release" }), true);
});

test("a section is removed by id and never takes a recreated namesake with it", async () => {
  await putSection("remove", "router", "Keep", 'root = Text("keep")');
  const { sections } = await putSection("remove", "router", "Done", 'root = Text("done")');
  const doneId = sectionId(sections[1]);
  assert.equal((await removeSection("remove", doneId))?.name, "Done");
  assert.deepEqual(
    (await readPad("remove")).sections.map((section) => section.name),
    ["Keep"],
  );
  assert.equal(await removeSection("remove", doneId), null);

  await putSection("remove", "router", "Done", 'root = Text("again")');
  assert.equal(await removeSection("remove", doneId), null);
  assert.equal((await readPad("remove")).sections.length, 2);

  for (const section of (await readPad("remove")).sections) await removeSection("remove", sectionId(section));
  assert.equal(await readPad("remove"), null);
});

test("the pad tool is recognized under each harness's name and no other", () => {
  for (const name of ["mcp__paseo__pad", "mcp_paseo_pad", "paseo.pad"]) assert.equal(isPadToolName(name), true, name);
  for (const name of ["mcp__paseo__pad2", "mcp__paseo_pad", "mcp_paseo__pad", "mcp_paseo_render_ui", "paseo.padx", "xpaseo.pad", "pad"]) {
    assert.equal(isPadToolName(name), false, name);
  }
});

test("a stale pad is reminded once per quiet stretch, and the agent's snooze or dismissal overrides that", async () => {
  const written = Date.parse((await putSection("stale", "router", "Workstream", 'root = Text("w")')).sections[0].updatedAt);
  assert.equal(nextReminderAt(await readPad("stale")), written + STALE_AFTER_MS);
  assert.equal(await claimReminder("stale", written + STALE_AFTER_MS - 1), null);

  const firstAt = written + STALE_AFTER_MS;
  const reminded = await claimReminder("stale", firstAt);
  assert.match(padStaleReminder(reminded, firstAt), /^\[pad\] Your pad has not changed in 1h: Workstream \(1h\)\./);
  assert.equal(await claimReminder("stale", firstAt), null, "a second check in the same minute sends nothing");
  assert.equal(nextReminderAt(await readPad("stale")), null, "no second reminder for the same quiet stretch");
  assert.equal(await claimReminder("stale", firstAt + 30 * STALE_AFTER_MS), null);

  // The agent asked to hear again: one more reminder, then quiet again.
  await snoozeReminder("stale", 10, firstAt);
  const snoozedAt = firstAt + 10 * 60_000;
  assert.equal(nextReminderAt(await readPad("stale")), snoozedAt);
  assert.ok(await claimReminder("stale", snoozedAt));
  assert.equal(nextReminderAt(await readPad("stale")), null);

  await snoozeReminder("stale", "dismiss", snoozedAt);
  assert.equal(nextReminderAt(await readPad("stale")), null);

  // The next write lifts the dismissal and restarts the hour from that write.
  const rewritten = Date.parse((await putSection("stale", "router", "Workstream", 'root = Text("w2")')).sections[0].updatedAt);
  assert.equal(nextReminderAt(await readPad("stale")), rewritten + STALE_AFTER_MS);
  assert.equal(await snoozeReminder("nobody", 10), null);
});

test("the pad tool snoozes with or without a section and refuses an empty call", async () => {
  const context = { agent: { id: "snoozer", workspaceId: "router" } };
  const call = (input) => padTool.execute(padTool.input.parse(input), context);
  assert.match((await call({ snooze: 30 })).text, /no pad/);
  assert.match((await call({ section: "Workstream", kind: "status", ui: 'root = Text("w")', snooze: "dismiss" })).text, /^Saved .*\nNo stale-pad reminder until your next write\.$/s);
  assert.equal((await readPad("snoozer")).reminder?.dismissed, true, "the snooze applies after the write, so the write cannot lift it");
  assert.match((await call({ snooze: 30 })).text, /^Next stale-pad reminder no earlier than /);
  assert.equal((await call({})).isError, true);
  assert.throws(() => padTool.input.parse({ snooze: 0 }));
});

// Board and explain areas.

const HOUR = 3_600_000;
const noFiles = async () => ({ ok: false, error: "no files in tests" });
async function lint(kind, spec) {
  const { problems, roots } = await specProblems(spec, noFiles);
  assert.deepEqual(problems, [], spec);
  return lintSection(kind, roots);
}
const words = (count) => "word ".repeat(count / 5).trim();
const flowchart = 'Diagram("flowchart LR\\n  A[Plan] --> B[Build]\\n  B --> C[Ship]")';

test("lint counts what the user sees first: diagram sources, closed Details and button actions are free", async () => {
  const long = "x".repeat(3000);
  const free = await lint(
    "status",
    `root = Stack([Text("Short line"), Diagram("flowchart LR\\n  A[${long}] --> B"), Details("More", [Text("${long}")]), Button("Go", Send("${long}")), Code("${long}")])`,
  );
  assert.deepEqual(free.errors, []);
  assert.equal(free.visibleChars, "Short line".length + "More".length + "Go".length);
  const open = await lint("status", `root = Details("More", [Text("${words(300)}")], open: true)`);
  assert.ok(open.visibleChars >= 300);
});

test("lint refuses what the pad cannot show and warns about what it shows badly", async () => {
  const table = (columns) => `root = Table([${Array.from({ length: columns }, (_, index) => `"c${index}"`).join(", ")}], [[${Array.from({ length: columns }, () => '"v"').join(", ")}]])`;
  assert.match((await lint("status", table(4))).errors[0], /4 columns/);
  assert.match((await lint("explain", table(5))).errors[0], /5 columns/);
  const three = await lint("status", table(3));
  assert.deepEqual(three.errors, []);
  assert.match(three.warnings[0], /3 columns/);
  assert.deepEqual((await lint("explain", table(3))).warnings, []);

  // Soft limit warns, one and a half times it refuses.
  const status = (chars) => `root = List([${Array.from({ length: chars / 100 }, () => `"${"y".repeat(100)}"`).join(", ")}])`;
  const over = await lint("status", status(1300));
  assert.deepEqual(over.errors, []);
  assert.match(over.warnings.join("\n"), /1300 characters/);
  assert.match((await lint("status", status(1900))).errors[0], /1900 characters/);
  assert.match((await lint("status", `root = Text("${"z".repeat(150)}")`)).warnings[0], /150 characters/);
  assert.deepEqual((await lint("explain", `root = Stack([${flowchart}, Text("${"z".repeat(150)}")])`)).warnings, []);
  assert.match((await lint("status", 'root = Stack([Text("a"), Text("b"), Text("c")])')).warnings[0], /3 Text blocks/);
  assert.match((await lint("action", 'root = Text("Should we ship?")')).warnings[0], /nothing to press/);
  assert.deepEqual((await lint("action", 'root = Stack([Text("Should we ship?"), Button("Ship", Send("ship"))])')).warnings, []);
});

test("an explain section needs a picture, and a Diagram has to be one the pad draws", async () => {
  assert.match((await lint("explain", 'root = Stack([Text("A long explanation"), List(["one", "two"])])')).errors[0], /picture or a structure/);
  assert.match((await lint("explain", `root = Details("Hidden", [${flowchart}])`)).errors[0], /picture or a structure/, "a closed Details hides the picture");
  assert.deepEqual((await lint("explain", `root = Stack([Text("How it flows"), ${flowchart}])`)).errors, []);
  assert.deepEqual((await lint("explain", 'root = Diagram("sequenceDiagram\\n  A->>B: hello")')).errors, []);
  assert.match((await lint("explain", 'root = Diagram("stateDiagram-v2\\n  [*] --> Idle")')).errors[0], /would show as source code/);
  const framed = await lint("explain", 'root = Diagram("flowchart LR\\n  subgraph Box\\n  A --> B\\n  end")');
  assert.deepEqual(framed.errors, []);
  assert.match(framed.warnings[0], /does not draw.*subgraph Box/);
});

test("the tool requires a kind to write, keeps it, and refuses to move a section to another kind", async () => {
  const context = { agent: { id: "kinds", workspaceId: "router" } };
  const call = (input) => padTool.execute(padTool.input.parse(input), context);
  const refused = await call({ section: "Progress", ui: 'root = Text("w")' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Pass `kind`/);
  assert.equal(await readPad("kinds"), null, "nothing saved without a kind");

  assert.match((await call({ section: "Progress", kind: "status", ui: 'root = Text("w")' })).text, /^Saved "Progress" \(status\)/);
  const moved = await call({ section: "Progress", kind: "explain", ui: `root = ${flowchart}` });
  assert.equal(moved.isError, true);
  assert.match(moved.text, /is a status section.*delete it first/);
  assert.equal((await readPad("kinds")).sections[0].kind, "status");
  assert.match((await call({ section: "Progress", ui: "" })).text, /^Deleted/, "deleting needs no kind");
  assert.match((await call({ section: "Progress", kind: "explain", ui: `root = ${flowchart}` })).text, /^Saved "Progress" \(explain\)/);

  const wide = await call({ section: "Wide", kind: "status", ui: 'root = Table(["a", "b", "c", "d"], [["1", "2", "3", "4"]])' });
  assert.equal(wide.isError, true);
  assert.match(wide.text, /^Not saved; the pad keeps the previous version/);
  const warned = await call({ section: "Narrow", kind: "status", ui: 'root = Table(["a", "b", "c"], [["1", "2", "3"]])' });
  assert.match(warned.text, /^Saved "Narrow" \(status\)\.\nLINT WARNING, saved anyway/);
});

test("pads written before kinds read as status and keep that kind", async () => {
  const section = { name: "Old progress", ui: 'root = Text("old")', updatedAt: "2026-11-01T00:00:00.000Z" };
  await mkdir(padRoot, { recursive: true });
  await writeFile(path.join(padRoot, "prekind.json"), JSON.stringify({ agentId: "prekind", workspaceId: "router", sections: [section], updatedAt: section.updatedAt }));
  assert.equal((await readPad("prekind")).sections[0].kind, "status");
  const context = { agent: { id: "prekind", workspaceId: "router" } };
  const moved = await padTool.execute(padTool.input.parse({ section: "Old progress", kind: "action", ui: 'root = Button("Ok", Send("ok"))' }), context);
  assert.equal(moved.isError, true);
  assert.equal((await putSection("prekind", "router", "Old progress", 'root = Text("new")')).sections[0].kind, "status");
});

test("a press stays on its section until the agent rewrites or deletes it, and every reply names it", async () => {
  const context = { agent: { id: "pressed", workspaceId: "router" } };
  const call = (input) => padTool.execute(padTool.input.parse(input), context);
  await call({ section: "Pick a database", kind: "action", ui: 'root = Stack([Text("Which one?"), Button("Postgres", Send("postgres"))])' });
  await call({ section: "Progress", kind: "status", ui: 'root = Text("w")' });
  const id = sectionId((await readPad("pressed")).sections[0]);
  const at = new Date().toISOString();
  assert.equal((await recordButtonPress("pressed", id, "Postgres", at)).lastButtonPress.label, "Postgres");
  assert.equal(await recordButtonPress("pressed", "gone", "Postgres", at), null);

  const reply = (await call({ section: "Progress", kind: "status", ui: 'root = Text("w2")' })).text;
  assert.match(reply, /action:\n {2}- "Pick a database": written .*; the user answered now ago via "Postgres"; update or delete this section now\nstatus:\n {2}- "Progress": written now/);
  assert.match(padStaleReminder(await readPad("pressed")), /The user already answered "Pick a database": update or delete it\./);

  await call({ section: "Pick a database", kind: "action", ui: 'root = Stack([Text("Postgres it is"), Button("Undo", Send("undo"))])' });
  assert.equal((await readPad("pressed")).sections.find((section) => section.name === "Pick a database").lastButtonPress, undefined);
  await recordButtonPress("pressed", id, "Undo", at);
  await call({ section: "Pick a database", ui: "" });
  assert.doesNotMatch((await call({ section: "Progress" })).text, /answered/);
});

test("explain sections expire after 48 hours into one low-priority note, and never hold off the board's reminder", async () => {
  const context = { agent: { id: "explain", workspaceId: "router" } };
  const call = (input) => padTool.execute(padTool.input.parse(input), context);
  await call({ section: "How deploys flow", kind: "explain", ui: `root = ${flowchart}` });
  const [written] = (await readPad("explain")).sections;
  const at = Date.parse(written.updatedAt);
  assert.equal(Date.parse(written.expiresAt), at + EXPLAIN_TTL_HOURS * HOUR);
  assert.equal(nextReminderAt(await readPad("explain")), null, "an explain-only pad has no stale board");

  await putSection("explain", "router", "Progress", 'root = Text("w")');
  const boardAt = Date.parse((await readPad("explain")).sections.find((section) => section.name === "Progress").updatedAt);
  await call({ section: "Another diagram", kind: "explain", ui: `root = ${flowchart}`, keepHours: 2 });
  assert.equal(nextReminderAt(await readPad("explain")), boardAt + STALE_AFTER_MS, "an explain write does not restart the board's hour");
  assert.doesNotMatch(padStaleReminder(await readPad("explain"), boardAt + STALE_AFTER_MS), /diagram|deploys/);

  // The agent as the reminder sees it: running or idle, archived, and whether a send gets through.
  const agent = { status: "idle", archivedAt: null, fails: false, sent: [] };
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: agent.status, archivedAt: agent.archivedAt } }),
        send: async (text, options) => {
          if (agent.fails) throw new Error("daemon unreachable");
          agent.sent.push([text, options.activeTurnBehavior]);
        },
      }),
    },
  };
  const remind = async (now) => remindExpiredExplains(paseo, await readPad("explain"), now);
  const dueAt = at + EXPLAIN_TTL_HOURS * HOUR;
  assert.equal(await remind(at + 2 * HOUR - 1), "none");

  agent.status = "running";
  assert.equal(await remind(dueAt), "busy", "a running agent is not interrupted");
  agent.status = "idle";
  agent.fails = true;
  assert.equal(await remind(dueAt), "failed");
  assert.equal(expiredExplains(await readPad("explain"), dueAt).length, 2, "a skipped or failed round leaves both due for the next check");
  assert.deepEqual(agent.sent, []);

  agent.fails = false;
  assert.equal(await remind(dueAt), "sent");
  assert.equal(agent.sent.length, 1);
  const [[text, behavior]] = agent.sent;
  assert.equal(behavior, "steer", "Paseo refuses a queued message from a plugin, which has no agent of its own");
  assert.match(text, /^\[pad\] Low priority: explain sections "How deploys flow" \(written 2d ago\), "Another diagram".*keepHours.*Nothing is deleted for you\.$/);
  assert.equal(await remind(at + 100 * HOUR), "none", "one note per expiry");
  assert.equal((await readPad("explain")).sections.length, 3, "expiry deletes nothing");

  const kept = await call({ section: "How deploys flow", keepHours: 24 });
  assert.match(kept.text, /^Kept "How deploys flow" until /);
  const section = (await readPad("explain")).sections.find((entry) => entry.name === "How deploys flow");
  assert.equal(section.expiryRemindedAt, undefined);
  assert.equal(expiredExplains(await readPad("explain"), Date.parse(section.expiresAt) - 1).length, 0, "not due yet, and the other one was already asked about");
  assert.deepEqual(
    expiredExplains(await readPad("explain"), Date.parse(section.expiresAt)).map((entry) => entry.name),
    ["How deploys flow"],
  );
  assert.equal((await call({ section: "Progress", keepHours: 5 })).isError, true);
});

test("app HTML is for explain sections only and skips the ui checks", async () => {
  const context = { agent: { id: "app", workspaceId: "router" } };
  const call = (input) => padTool.execute(padTool.input.parse(input), context);
  const html = "<svg viewBox='0 0 10 10'><circle cx='5' cy='5' r='4'/></svg>";
  assert.equal((await call({ section: "Ring", kind: "status", format: "app", ui: html })).isError, true);
  assert.match((await call({ section: "Ring", kind: "explain", format: "app", ui: `\`\`\`app\n${html}\n\`\`\`` })).text, /^Saved "Ring" \(explain\)/);
  const [section] = (await readPad("app")).sections;
  assert.equal(section.format, "app");
  assert.equal(section.ui, html);
  assert.match((await call({ section: "Ring" })).text, /Kind: explain \(app HTML\)/);
});

test("a comment reaches the agent prefixed with its section, like a button", () => {
  assert.equal(padComment("Pick a database", "  Why not SQLite?\n"), "[pad: Pick a database] Why not SQLite?");
});

test("a deletion on an archived agent's pad waits for the user to choose whether to wake it", async () => {
  const fakePaseo = (archivedAt) => {
    const sent = [];
    return { sent, paseo: { agents: { ref: () => ({ refresh: async () => ({ agent: { archivedAt } }), send: async (text) => sent.push(text) }) } } };
  };
  const removeOnce = () => {
    let calls = 0;
    const remove = async () => {
      calls++;
      return { name: "Done" };
    };
    return { remove, calls: () => calls };
  };
  const notice = (removed) => `removed ${removed.name}`;

  const archived = fakePaseo("2026-12-01T00:00:00.000Z");
  const asked = removeOnce();
  assert.deepEqual(await deleteAndTell(archived.paseo, "a", undefined, asked.remove, notice), { removed: null, archived: true });
  assert.equal(asked.calls(), 0, "nothing is deleted before the user chooses");

  const quiet = removeOnce();
  assert.deepEqual(await deleteAndTell(archived.paseo, "a", false, quiet.remove, notice), { removed: { name: "Done" } });
  await sleep(0);
  assert.deepEqual(archived.sent, [], "deleting quietly sends nothing, so the agent stays asleep");

  assert.deepEqual((await deleteAndTell(archived.paseo, "a", true, removeOnce().remove, notice)).removed, { name: "Done" });
  await sleep(0);
  assert.deepEqual(archived.sent, ["removed Done"]);

  const live = fakePaseo(null);
  assert.deepEqual((await deleteAndTell(live.paseo, "b", undefined, removeOnce().remove, notice)).removed, { name: "Done" });
  await sleep(0);
  assert.deepEqual(live.sent, ["removed Done"], "a live agent is told without asking");
});

test("no section name may contain the middle dot or its lookalikes, old ones included", async () => {
  const context = { agent: { id: "dots", workspaceId: "router" } };
  const call = (input) => padTool.execute(padTool.input.parse(input), context);
  for (const name of ["MR 12 · review", "MR 12•review", "MR 12・review"]) {
    const refused = await call({ section: name, kind: "status", ui: 'root = Text("w")' });
    assert.equal(refused.isError, true, name);
    assert.match(refused.text, /may not contain/);
  }
  await putSection("dots", "router", "Old · name", 'root = Text("old")');
  const rewrite = await call({ section: "Old · name", kind: "status", ui: 'root = Text("new")' });
  assert.equal(rewrite.isError, true);
  assert.match(rewrite.text, /Delete "Old · name" with `ui: ""` and write it under the new name/);
  assert.match((await call({ section: "Old · name", ui: "" })).text, /^Deleted/, "an old name can still be deleted");
  assert.match((await call({ section: "MR 12: review", kind: "status", ui: 'root = Text("w")' })).text, /^Saved/);
});

test("only a board change lifts the agent's dismissal of the stale reminder", async () => {
  await putSection("dismiss", "router", "Progress", 'root = Text("w")');
  await snoozeReminder("dismiss", "dismiss");
  await putSection("dismiss", "router", "Diagram", `root = ${flowchart}`, undefined, { kind: "explain" });
  assert.equal((await readPad("dismiss")).reminder?.dismissed, true, "an explain write keeps the dismissal");
  await putSection("dismiss", "router", "Diagram", null);
  assert.equal((await readPad("dismiss")).reminder?.dismissed, true, "an explain delete keeps it too");
  assert.equal(nextReminderAt(await readPad("dismiss")), null);
  await putSection("dismiss", "router", "Progress", 'root = Text("w2")');
  assert.equal((await readPad("dismiss")).reminder?.dismissed, undefined, "a board write lifts it");
});

test("a section counts as answered only when a press actually sent the agent a message", () => {
  const recorded = [];
  const answers = trackAnswers((label) => recorded.push(label));
  answers.pressed("Open the MR");
  answers.pressed("Copy the command");
  assert.deepEqual(recorded, [], "link, copy, set and queue buttons send nothing");
  answers.pressed("Push now");
  answers.delivered();
  assert.deepEqual(recorded, ["Push now"]);
  answers.delivered("Comment");
  answers.delivered("Refresh");
  answers.delivered();
  assert.deepEqual(recorded, ["Push now", "Comment", "Refresh", "Reply"], "a send without a press, such as a Form's own submit, still counts");
});
