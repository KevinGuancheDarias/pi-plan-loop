/**
 * pi-plan-loop — a plan → approve → implement → review coding loop for Pi.
 *
 * Requires the pi-subagents extension (@tintinweb/pi-subagents), which provides
 * the SubagentWorkflow tool used by the loop.
 *
 * Usage:
 *   /planloop on    enable loop mode for this session (footer shows "plan-loop: on")
 *   /planloop off   disable it
 *
 * When enabled, the main agent must, for every non-trivial coding task:
 *   1. PLAN          — investigate read-only, write a concise plan
 *   2. APPROVE       — call the plan_approval tool; revise on rejection, never implement unapproved
 *   3. IMPLEMENT+REVIEW — call SubagentWorkflow name "plan-implement-review" with
 *                         { task, plan, maxRounds? }; it loops an implementer and a reviewer
 *                         until the review approves or the round cap is hit
 *   4. REPORT        — summarize the workflow outcome for the user
 *
 * On session start the bundled workflow script is (re)installed to
 * <agent dir>/workflows/plan-implement-review.js so SubagentWorkflow({ name }) can
 * resolve it.
 */

import { type ExtensionAPI, getAgentDir, getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, Text, type Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKFLOW_NAME = "plan-implement-review";
const BUNDLED_WORKFLOW = join(dirname(fileURLToPath(import.meta.url)), "workflows", `${WORKFLOW_NAME}.js`);

/** Protocol injected into the system prompt while loop mode is on. */
const LOOP_PROTOCOL = [
  "PLAN-LOOP MODE IS ACTIVE (pi-plan-loop extension). For every non-trivial coding task, follow this loop exactly:",
  "1. PLAN — investigate the codebase as needed (prefer read-only tools), then write a concise numbered implementation plan.",
  "2. APPROVE — call the plan_approval tool with the plan. If the user rejects it with feedback, revise the plan and call plan_approval again. NEVER implement without an approval.",
  "3. IMPLEMENT + REVIEW — once approved, call SubagentWorkflow with name \"plan-implement-review\" and args { \"task\": \"<the user's original task verbatim>\", \"plan\": \"<the approved plan>\", \"maxRounds\": 4 }. That workflow orchestrates an implementation subagent and a review subagent in a loop until the review approves or the round cap is hit. Do not edit the code yourself in this step.",
  "4. REPORT — summarize the workflow result for the user: ok/failed, number of rounds, remaining issues if any.",
  "Trivial questions or single-line edits: answer directly, skip the loop.",
  "This mode requires the pi-subagents extension. If SubagentWorkflow is not available, tell the user to install it (pi install npm:@tintinweb/pi-subagents) instead of improvising the loop.",
].join("\n");

/**
 * Install the bundled workflow script into <agent dir>/workflows/ so that
 * SubagentWorkflow({ name: "plan-implement-review" }) resolves it.
 * Idempotent; rewrites only when the content changed.
 */
function installWorkflow(ctx: { notify: (msg: string, type?: "info" | "warning" | "error") => void }): boolean {
  const source = readFileSync(BUNDLED_WORKFLOW, "utf8");
  const target = join(getAgentDir(), "workflows", `${WORKFLOW_NAME}.js`);
  if (existsSync(target) && readFileSync(target, "utf8") === source) return false;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, source);
  ctx.notify(`pi-plan-loop: installed workflow "${WORKFLOW_NAME}" → ${target}`, "info");
  return true;
}

/**
 * Tool-call renderer for plan_approval: bold title line + the full plan as
 * rendered markdown, so the user can actually read the plan before approving.
 * (Without a renderCall, pi's fallback collapses args to one truncated line.)
 */
class PlanApprovalCall implements Component {
  private readonly header: Text;
  private readonly body: Markdown;

  constructor(theme: Theme) {
    this.header = new Text(theme.fg("toolTitle", theme.bold("plan_approval")), 0, 0);
    this.body = new Markdown("", 0, 0, getMarkdownTheme());
  }

  setPlan(plan: string): void {
    this.body.setText(plan);
  }

  render(width: number): readonly string[] {
    return [...this.header.render(width), ...this.body.render(width)];
  }

  invalidate(): void {
    this.body.invalidate();
  }
}

// ---- PiTether first-party interop protocol (pi-tether:* on pi.events) ----
// Canonical spec + types: the PiTether repo's `bridge/src/firstparty/`.
// The vocabulary is inlined here because extensions never import across
// module roots (the bridge has zero runtime deps and a separate install).

const PT_REQUEST_CHANNEL = "pi-tether:request";
const PT_RESPONSE_CHANNEL = "pi-tether:response";
const PT_CANCEL_CHANNEL = "pi-tether:cancel";
const PT_PROTOCOL_VERSION = 1;
/** No bridge answer within this window → assume PiTether isn't loaded. */
const PT_PROBE_MS = 400;

/** The bridge's answer to a ui.confirm request. */
interface RemoteConfirmAnswer {
  ok: boolean;
  /** The clicked button id; null when cancelled / timed out / refused. */
  actionId: string | null;
}

/**
 * Mirror a confirmation to PiTether remote clients (first-party protocol).
 * Resolves with the bridge's answer, or null when no bridge answered within
 * PT_PROBE_MS (PiTether not loaded in this session — behave like before).
 */
function requestRemoteConfirm(
  pi: ExtensionAPI,
  requestId: string,
  caption: string,
): Promise<RemoteConfirmAnswer | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: RemoteConfirmAnswer | null): void => {
      if (done) return;
      done = true;
      clearTimeout(probe);
      off();
      resolve(value);
    };
    const probe = setTimeout(() => finish(null), PT_PROBE_MS);
    const off = pi.events.on(PT_RESPONSE_CHANNEL, (data) => {
      const res = data as
        | { id?: unknown; ok?: unknown; payload?: { actionId?: unknown } }
        | null;
      if (!res || res.id !== requestId) return;
      finish({
        ok: res.ok === true,
        actionId: typeof res.payload?.actionId === "string" ? res.payload.actionId : null,
      });
    });
    pi.events.emit(PT_REQUEST_CHANNEL, {
      v: PT_PROTOCOL_VERSION,
      id: requestId,
      feature: "ui.confirm",
      payload: {
        title: "Approve plan?",
        caption,
        actions: [
          { id: "approve", label: "Yes, approve", kind: "primary" },
          { id: "reject", label: "No, reject", kind: "danger" },
        ],
      },
    });
  });
}

/** Tell the bridge to close a pending modal (the terminal answered first). */
function cancelRemoteConfirm(pi: ExtensionAPI, requestId: string): void {
  pi.events.emit(PT_CANCEL_CHANNEL, { v: PT_PROTOCOL_VERSION, id: requestId });
}

/**
 * Mirror a free-text input request (ui.input) to PiTether remote clients.
 * Resolves with the bridge's answer, or null when no bridge answered within
 * PT_PROBE_MS (PiTether not loaded / no clients yet — the native dialog
 * decides).
 */
function requestRemoteInput(
  pi: ExtensionAPI,
  requestId: string,
  title: string,
  placeholder: string,
): Promise<{ ok: boolean; text: string | null } | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: { ok: boolean; text: string | null } | null): void => {
      if (done) return;
      done = true;
      clearTimeout(probe);
      off();
      resolve(value);
    };
    const probe = setTimeout(() => finish(null), PT_PROBE_MS);
    const off = pi.events.on(PT_RESPONSE_CHANNEL, (data) => {
      const res = data as
        | { id?: unknown; ok?: unknown; payload?: { text?: unknown } }
        | null;
      if (!res || res.id !== requestId) return;
      finish({
        ok: res.ok === true,
        text: typeof res.payload?.text === "string" ? res.payload.text : null,
      });
    });
    pi.events.emit(PT_REQUEST_CHANNEL, {
      v: PT_PROTOCOL_VERSION,
      id: requestId,
      feature: "ui.input",
      payload: { title, placeholder },
    });
  });
}

/** Loop mode starts enabled when PI_PLAN_LOOP=1 (useful for non-interactive runs). */
function envEnabled(): boolean {
  return process.env.PI_PLAN_LOOP === "1" || process.env.PI_PLAN_LOOP === "true";
}

/** The plan markdown for the remote modal caption (lenient on the arg). */
function planOf(params: { plan?: unknown }): string {
  return typeof params.plan === "string" && params.plan.length > 0
    ? params.plan
    : "(no plan provided)";
}

export default function (pi: ExtensionAPI) {
  let enabled = envEnabled();

  pi.on("session_start", (_event, ctx) => {
    enabled = envEnabled();
    installWorkflow(ctx.ui);
  });

  // While loop mode is on, append the protocol to the system prompt rules.
  pi.on("before_agent_start", (event) => {
    if (!enabled) return;
    event.systemPromptOptions.promptGuidelines.push(LOOP_PROTOCOL);
  });

  pi.registerTool({
    name: "plan_approval",
    label: "Plan approval",
    description:
      "Present an implementation plan to the user and wait for their approval. Returns { decision: \"approved\" | \"rejected\", feedback }. Call this before starting the plan-implement-review workflow; revise the plan and call again on rejection.",
    promptGuidelines: [
      "Use plan_approval to get explicit user approval of an implementation plan before calling SubagentWorkflow with name \"plan-implement-review\".",
    ],
    parameters: Type.Object({
      plan: Type.String({ description: "The full implementation plan in markdown, shown to the user" }),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const result = (obj: { decision: "approved" | "rejected"; feedback: string; warning?: string }) => ({
        content: [{ type: "text", text: JSON.stringify(obj) }],
        details: obj,
      });

      if (!ctx.hasUI) {
        // Non-interactive modes (print/json): nothing can ask, so approve with a warning.
        return result({
          decision: "approved",
          feedback: "",
          warning: "No UI available in this mode; plan was auto-approved without user review.",
        });
      }

      // The plan itself is visible in the tool call arguments in the TUI transcript
      // (rendered as markdown by PlanApprovalCall below).
      //
      // PiTether first-party protocol: ALSO mirror the approval as a modal on
      // remote clients (pi-tether:request / :response). Both places show it;
      // first answer wins — the phone answering first closes the native
      // dialog, the terminal answering first closes the phone modal. Without
      // a PiTether bridge in the session (probe times out) this behaves
      // exactly like before.
      const requestId = `planloop:approve:${toolCallId}`;
      const controller = new AbortController();
      const remote = requestRemoteConfirm(pi, requestId, planOf(params));
      const native = ctx.ui.confirm("Approve plan?", "Read the plan in the plan_approval tool call above.", {
        signal: controller.signal,
      });

      const winner = await Promise.race([
        remote.then((r) => ({ src: "remote" as const, r })),
        native.then((ok) => ({ src: "native" as const, ok })),
      ]);

      let ok: boolean;
      if (winner.src === "remote" && winner.r && winner.r.ok && winner.r.actionId !== null) {
        // The phone answered: close the native dialog, first answer wins.
        ok = winner.r.actionId === "approve";
        controller.abort();
      } else {
        // The terminal decides (it answered first, or the bridge was
        // unreachable / had no clients / the phone cancelled). Either way
        // the approval is no longer pending remotely: cancel so a modal a
        // late-joining client would snapshot never outlives the prompt.
        ok = winner.src === "native" ? winner.ok : await native;
        cancelRemoteConfirm(pi, requestId);
      }

      if (ok) return result({ decision: "approved", feedback: "" });

      // Rejected: ask for a reason in BOTH places (first answer wins), same
      // race pattern as the approval. Phone cancel = "no reason given".
      const fbId = `planloop:feedback:${toolCallId}`;
      const fbController = new AbortController();
      const fbRemote = requestRemoteInput(
        pi,
        fbId,
        "Plan rejected — what should change?",
        "Type a reason (optional)…",
      );
      const fbNative = ctx.ui.input("Plan rejected — what should change?", "", {
        signal: fbController.signal,
      });
      const fbWinner = await Promise.race([
        fbRemote.then((r) => ({ src: "remote" as const, r })),
        fbNative.then((v) => ({ src: "native" as const, v })),
      ]);
      let feedback: string;
      if (fbWinner.src === "remote" && fbWinner.r && fbWinner.r.ok === true) {
        feedback = typeof fbWinner.r.text === "string" ? fbWinner.r.text : "";
        fbController.abort(); // close the native input: phone answered
      } else if (fbWinner.src === "native") {
        feedback = fbWinner.v ?? "";
      } else {
        feedback = (await fbNative) ?? "";
      }
      // The approval is settled: never leave a stale feedback modal behind.
      cancelRemoteConfirm(pi, fbId);
      return result({ decision: "rejected", feedback });
    },
    renderCall(args: { plan?: string }, theme: Theme, context: { lastComponent?: Component }): Component {
      const view = (context.lastComponent as PlanApprovalCall | undefined) ?? new PlanApprovalCall(theme);
      view.setPlan(typeof args.plan === "string" ? args.plan : "");
      return view;
    },
    renderResult(
      result: { details?: { decision?: string; feedback?: string; warning?: string } },
      _options: unknown,
      theme: Theme,
      _context: unknown,
    ): Component {
      const d = result.details;
      if (!d || !d.decision) return new Text("", 0, 0);
      let text =
        d.decision === "approved"
          ? theme.fg("success", "✓ Plan approved")
          : theme.fg("error", "✗ Plan rejected");
      if (d.warning) text += theme.fg("warning", ` — ${d.warning}`);
      if (d.decision === "rejected" && d.feedback) text += `\n  ${theme.fg("muted", d.feedback)}`;
      return new Text(text, 0, 0);
    },
  });

  pi.registerCommand("planloop", {
    description: "Toggle the plan → approve → implement → review coding loop (/planloop on|off)",
    handler: async (args, ctx) => {
      // Mirror UI notices to remote clients: the PiTether bridge turns any
      // custom message whose customType ends in "-notice" into an ephemeral
      // toast (filtered from the LLM context by the bridge).
      const notice = (text: string, level: "info" | "warning" | "error" = "info") => {
        ctx.ui.notify(text, level);
        pi.sendMessage(
          { customType: "planloop-notice", content: text, display: true, details: { level } },
          { triggerTurn: false },
        );
      };

      const arg = (args || "").trim().toLowerCase();
      if (arg === "on") enabled = true;
      else if (arg === "off") enabled = false;
      else {
        notice("Usage: /planloop on | /planloop off");
        return;
      }

      if (enabled) {
        installWorkflow(ctx.ui);
        ctx.ui.setStatus("planloop", "plan-loop: on");
        notice(
          "Plan-loop mode ON — coding tasks now go through plan → approval → implement/review subagent loop.",
        );
      } else {
        ctx.ui.setStatus("planloop", undefined);
        notice("Plan-loop mode OFF.");
      }
    },
  });
}