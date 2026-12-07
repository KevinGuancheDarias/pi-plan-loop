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

import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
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

/** Loop mode starts enabled when PI_PLAN_LOOP=1 (useful for non-interactive runs). */
function envEnabled(): boolean {
  return process.env.PI_PLAN_LOOP === "1" || process.env.PI_PLAN_LOOP === "true";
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
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const json = (obj: object) => ({ content: [{ type: "text", text: JSON.stringify(obj) }], details: {} });

      if (!ctx.hasUI) {
        // Non-interactive modes (print/json): nothing can ask, so approve with a warning.
        return json({
          decision: "approved",
          feedback: "",
          warning: "No UI available in this mode; plan was auto-approved without user review.",
        });
      }

      // The plan itself is visible in the tool call arguments in the TUI transcript.
      const ok = await ctx.ui.confirm("Approve plan?", "Read the plan in the plan_approval tool call above.");
      if (ok) return json({ decision: "approved", feedback: "" });

      const feedback = await ctx.ui.input("Plan rejected — what should change?", "");
      return json({ decision: "rejected", feedback: feedback ?? "" });
    },
  });

  pi.registerCommand("planloop", {
    description: "Toggle the plan → approve → implement → review coding loop (/planloop on|off)",
    handler: async (args, ctx) => {
      const arg = (args || "").trim().toLowerCase();
      if (arg === "on") enabled = true;
      else if (arg === "off") enabled = false;
      else {
        ctx.ui.notify("Usage: /planloop on | /planloop off", "info");
        return;
      }

      if (enabled) {
        installWorkflow(ctx.ui);
        ctx.ui.setStatus("planloop", "plan-loop: on");
        ctx.ui.notify(
          "Plan-loop mode ON — coding tasks now go through plan → approval → implement/review subagent loop.",
          "info",
        );
      } else {
        ctx.ui.setStatus("planloop", undefined);
        ctx.ui.notify("Plan-loop mode OFF.", "info");
      }
    },
  });
}