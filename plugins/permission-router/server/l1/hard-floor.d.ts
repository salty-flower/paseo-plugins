import type { ActionEnvelope, HardFloorResult } from "./l1";

export function isCredentialPath(targetPath: string): boolean;

export function evaluateHardFloor(envelope: ActionEnvelope, policy: unknown): HardFloorResult;

export function classifyBoundary(envelope: ActionEnvelope, hardFloorResult: HardFloorResult, options?: { workdir?: string; repoRoot?: string }): "hard_floor" | "pure_sandbox_local" | "cross_boundary";
