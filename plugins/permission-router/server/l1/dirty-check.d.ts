import type { ActionEnvelope, DirtyReport } from "./l1";

export function inspectExecutionTargets(envelope: ActionEnvelope, options?: { workdir?: string; deadlineMs?: number }): Promise<DirtyReport>;
