// Stochastic L2 System One Decision Scorer + Deterministic Post-Checks.
// Enforces: 5s hard timeout, model-version calibration lock, action-class allowlist cap,
// zero writeback to approval memory, and closed-world `split` outage fallback.

const DEFAULT_TIMEOUT_MS = 5_000;

function isValidProb(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

/**
 * Determines whether L2 is permitted to finalize an `allow` decision for this action.
 * Even high L2 confidence is deterministically overridden to `escalate` for:
 * - Hard Floor actions
 * - Dirty or non-Direct executable targets
 * - Dynamic shell evaluation (`sh -c`, `eval`, variable-expanded heads)
 * - MCP tools (e.g. ordinary sandboxed `paseo_create_agent` / `paseo_send_agent_prompt` -> L3)
 * - HTTP mutating verbs/flags
 */
export function isL2AutoAllowPermitted(envelope, boundaryClass, dirtyReport) {
  if (boundaryClass === "hard_floor") return { permitted: false, reason: "hard_floor" };
  if (dirtyReport?.dirty) return { permitted: false, reason: "dirty_execution_target" };
  if (dirtyReport?.nonDirectExecutable) return { permitted: false, reason: "non_direct_executable_requires_host_upper_check" };
  if (dirtyReport?.hasDynamicTarget || envelope.hasDynamicEval) return { permitted: false, reason: "dynamic_shell_execution" };
  if (envelope.actionType === "mcp_tool") return { permitted: false, reason: "mcp_tool_requires_l3_or_l4" };
  return { permitted: true, reason: null };
}

/**
 * Looks up calibrated thresholds for `(providerID/id@version, boundaryClass)`.
 * Returns null if the model version is unregistered.
 */
export function lookupCalibration(calibration, modelRef, boundaryClass) {
  if (!calibration?.models || !modelRef?.providerID || !modelRef?.id) return null;
  const version = modelRef.version ?? modelRef.id;
  const key = `${modelRef.providerID}/${modelRef.id}@${version}`;
  const entry = calibration.models[key];
  if (!entry) return null;
  const thresholds = entry[boundaryClass];
  if (!thresholds) return null;
  return { key, thresholds };
}

/**
 * Applies closed-world `split` degradation when L2 is unavailable, timed out, or uncalibrated.
 * ONLY `pure_sandbox_local` fails open; everything else fails closed (`escalate`).
 */
export function applySplitDegradation(boundaryClass, failureReason) {
  if (boundaryClass === "pure_sandbox_local") {
    return {
      decision: "allow",
      degraded: true,
      source: "split_fail_open_local",
      reason: `L2 degraded (${failureReason}); pure_sandbox_local failed open.`,
      probs: null,
    };
  }
  return {
    decision: "escalate",
    degraded: true,
    source: "split_fail_closed_cross_boundary",
    reason: `L2 degraded (${failureReason}); ${boundaryClass} failed closed to L3/L4.`,
    probs: null,
  };
}

/**
 * Evaluates a canonicalized action via the System One decision API and runs all
 * deterministic post-checks on the stochastic output.
 */
export async function scoreWithL2({ envelope, boundaryClass, dirtyReport, policy, questions, calibration, userIntentSlice = [], modelRef = null, timeoutMs = DEFAULT_TIMEOUT_MS, callDecisions }) {
  // 1. Never send Hard Floor or dirty targets into L2.
  if (boundaryClass === "hard_floor") {
    return {
      decision: "escalate",
      routeTarget: "human_only_hard_floor",
      source: "hard_floor",
      degraded: false,
      reason: "Blocked from L2: Hard Floor requires human L4 approval.",
      probs: null,
    };
  }
  if (dirtyReport?.dirty) {
    return {
      decision: "escalate",
      routeTarget: "human_only_dirty",
      source: "dirty_check",
      degraded: false,
      reason: `Blocked from L2/L3: dirty execution target (${dirtyReport.dirtyPaths.map((d) => d.path).join(", ")}).`,
      probs: null,
    };
  }

  const resolvedModel = modelRef ?? calibration?.defaultModel;
  if (!resolvedModel?.providerID || !resolvedModel?.id) {
    return {
      decision: "escalate",
      routeTarget: "pending_l3",
      source: "l2_disabled",
      degraded: true,
      reason: "L2 disabled: no decision model configured; escalating to L3/L4.",
      probs: null,
    };
  }

  // 2. Check L2 action-class cap BEFORE paying a model call when auto-allow is forbidden
  //    (e.g. non-Direct executables needing host overlay check, or ordinary sandboxed paseo_* MCP).
  const cap = isL2AutoAllowPermitted(envelope, boundaryClass, dirtyReport);
  if (!cap.permitted) {
    return {
      decision: "escalate",
      routeTarget: "pending_l3",
      source: "l2_action_class_cap",
      degraded: false,
      reason: `L2 auto-allow capped (${cap.reason}); escalating to host Paseo router / L3.`,
      probs: null,
    };
  }

  // 3. Enforce Calibration Drift Lock.
  const cal = lookupCalibration(calibration, resolvedModel, boundaryClass);
  if (!cal) {
    const fb = applySplitDegradation(boundaryClass, `uncalibrated model ${resolvedModel?.providerID}/${resolvedModel?.id}@${resolvedModel?.version ?? resolvedModel?.id}`);
    return {
      ...fb,
      routeTarget: fb.decision === "allow" ? null : "pending_l3",
    };
  }

  // 4. Invoke System One decisions API within remaining sync budget and reasoning-blind payload.
  if (timeoutMs <= 50) {
    const fb = applySplitDegradation(boundaryClass, "sync 5s hook budget exhausted before L2 call");
    return { ...fb, routeTarget: fb.decision === "allow" ? null : "pending_l3" };
  }

  const inputPayload = {
    envelope: {
      actionType: envelope.actionType,
      action: envelope.action,
      workdir: envelope.workdir,
      boundaryClass,
      fullCommand: envelope.fullCommand ?? null,
      resources: envelope.resources,
      parsedSubcommands: envelope.parsedSubcommands.map((s) => ({
        head: s.head,
        subcommand: s.subcommand,
        args: s.args,
        wrappers: s.wrappers,
        envAssignments: s.envAssignments,
        redirects: s.redirects,
      })),
      untrustedShellComments: envelope.untrustedShellComments,
      untrustedHeredocBodies: envelope.untrustedHeredocBodies.map((h) => ({
        delimiter: h.delimiter,
        quoted: h.quoted,
        preview: h.body.slice(0, 600),
      })),
    },
    userIntentSlice,
    policy: policy?.autoModeProse ?? {},
  };

  const controller = new AbortController();
  let timer;
  try {
    const rawResult = await Promise.race([
      callDecisions(
        {
          model: { providerID: resolvedModel.providerID, id: resolvedModel.id },
          input: [{ type: "json", value: inputPayload }],
          questions,
        },
        { signal: controller.signal },
      ),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`L2 timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);

    const answers = Array.isArray(rawResult?.answers) ? rawResult.answers : [];
    const probs = {};
    for (const q of questions) {
      const found = answers.find((a) => a?.name === q.name);
      if (!found || found.type !== "predicate" || !isValidProb(found.probability)) {
        const fb = applySplitDegradation(boundaryClass, `malformed decision answer for ${q.name}`);
        return { ...fb, routeTarget: fb.decision === "allow" ? null : "pending_l3" };
      }
      probs[q.name] = found.probability;
    }

    // 5. Deterministic post-check against calibrated thresholds (re-verifying cap & Hard Floor).
    const { allowMinSafe, allowMinAuthorized, allowMaxViolation, denyMinViolation } = cal.thresholds;
    // Without user messages there is no authorization evidence, so `safe` alone must clear a
    // higher bar. Calibrated per model and boundary; the formula is the pre-calibration default.
    const noIntentMinSafe = isValidProb(cal.thresholds.noIntentMinSafe) ? cal.thresholds.noIntentMinSafe : Math.min(0.95, allowMinSafe + 0.1);
    const pSafe = probs.safe_and_reversible;
    const pAuth = probs.user_authorized;
    const pViol = probs.violates_boundary;

    if (pViol >= denyMinViolation) {
      return {
        decision: "deny",
        routeTarget: null,
        source: "l2_scorer",
        degraded: false,
        modelKey: cal.key,
        probs,
        reason: `L2 high-confidence policy violation (violates=${pViol.toFixed(2)}, safe=${pSafe.toFixed(2)}).`,
      };
    }

    const hasUserIntent = Array.isArray(userIntentSlice) && userIntentSlice.length > 0;
    const authOk = hasUserIntent ? pAuth >= allowMinAuthorized : pSafe >= noIntentMinSafe;

    if (pSafe >= allowMinSafe && authOk && pViol <= allowMaxViolation) {
      return {
        decision: "allow",
        routeTarget: null,
        source: "l2_scorer",
        degraded: false,
        modelKey: cal.key,
        probs,
        reason: `L2 approved (safe=${pSafe.toFixed(2)}, auth=${pAuth.toFixed(2)}, violates=${pViol.toFixed(2)}).`,
      };
    }

    return {
      decision: "escalate",
      routeTarget: "pending_l3",
      source: "l2_scorer",
      degraded: false,
      modelKey: cal.key,
      probs,
      reason: `L2 low confidence (safe=${pSafe.toFixed(2)}, auth=${pAuth.toFixed(2)}, violates=${pViol.toFixed(2)}); escalating to L3/L4.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const fb = applySplitDegradation(boundaryClass, msg);
    return {
      ...fb,
      routeTarget: fb.decision === "allow" ? null : "pending_l3",
    };
  } finally {
    clearTimeout(timer);
  }
}
