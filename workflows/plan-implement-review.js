export const meta = {
  name: "plan-implement-review",
  description: "Implement an approved plan, then loop implement/review agents until review passes",
  whenToUse: "Called by the main agent with { task, plan, maxRounds? } after the user approved the plan via plan_approval",
  phases: [
    { title: "Implement", detail: "implementer subagent writes the code per the plan" },
    { title: "Review", detail: "reviewer subagent checks the result against the plan" },
  ],
};

// args: { task: string, plan: string, maxRounds?: number }
const task = args && args.task;
const plan = args && args.plan;
const maxRounds = Math.min(Math.max((args && args.maxRounds) || 4, 1), 10);

if (typeof task !== "string" || !task || typeof plan !== "string" || !plan) {
  throw new Error("args must be an object with { task, plan } non-empty strings");
}

const IMPL_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "What was implemented and how" },
    filesChanged: { type: "array", items: { type: "string" }, description: "Paths created or modified" },
    notes: { type: "string", description: "Tests/build run, known gaps, anything the reviewer must check" },
  },
  required: ["summary", "filesChanged"],
};

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    approved: {
      type: "boolean",
      description: "true only if the implementation fully satisfies the task and plan with no must-fix issues",
    },
    issues: {
      type: "array",
      items: { type: "string" },
      description: "Concrete, actionable fixes required; empty when approved",
    },
    summary: { type: "string", description: "Short verdict explanation" },
  },
  required: ["approved", "issues", "summary"],
};

let round = 0;
let feedback = "";
let impl = null;

while (round < maxRounds) {
  round++;

  phase("Implement");
  if (round === 1) {
    impl = await agent(
      [
        "You are the implementation agent. Implement the following plan exactly.",
        "Work in the current repository: create or edit files, and verify your work by running",
        "relevant tests, builds, or scripts when they exist.",
        "",
        "ORIGINAL TASK:",
        task,
        "",
        "APPROVED PLAN:",
        plan,
        "",
        "When done, report through the structured output tool.",
      ].join("\n"),
      { label: "implement", phase: "Implement", schema: IMPL_SCHEMA },
    );
  } else {
    // resume keeps the implementer's context across rounds (no schema allowed with resume).
    log("Round " + round + ": sending review feedback back to the same implementer");
    impl = await agent(
      [
        "The reviewer did NOT approve the implementation. Fix every issue listed below,",
        "keeping the rest of the implementation intact, and re-verify (tests/build).",
        "",
        "REVIEW ISSUES FROM ROUND " + (round - 1) + ":",
        feedback,
        "",
        "When done, reply with a short summary of what you changed and how you verified it.",
      ].join("\n"),
      { label: "implement", phase: "Implement", resume: "implement" },
    );
  }

  if (impl === null) {
    const why = typeof agentError === "function" ? agentError("implement") : undefined;
    return {
      ok: false,
      rounds: round,
      error: "implement agent failed" + (why ? ": " + why : ""),
      lastIssues: feedback || undefined,
    };
  }

  phase("Review");
  const review = await agent(
    [
      "You are a review agent. Review the implementation that was just completed in the current",
      "working tree. Inspect the actual code: read the changed files, run git diff / git status,",
      "and run tests or a build when they are quick. Do NOT modify any files.",
      "",
      "Judge strictly against the original task and the approved plan. A finding is must-fix if",
      "the code is wrong, incomplete versus the plan, breaks existing behavior, or is a real bug.",
      "Style nits are not must-fix unless the plan explicitly required them.",
      "",
      "ORIGINAL TASK:",
      task,
      "",
      "APPROVED PLAN:",
      plan,
      "",
      "IMPLEMENTER REPORT (round " + round + "):",
      typeof impl === "string" ? impl : JSON.stringify(impl, null, 2),
      "",
      "Report your verdict through the structured output tool.",
    ].join("\n"),
    { label: "review-" + round, phase: "Review", schema: REVIEW_SCHEMA },
  );

  if (review === null) {
    const why = typeof agentError === "function" ? agentError("review-" + round) : undefined;
    return {
      ok: false,
      rounds: round,
      error: "review agent failed" + (why ? ": " + why : ""),
      implementation: impl,
    };
  }

  if (review.approved) {
    log("Round " + round + ": review approved");
    return { ok: true, rounds: round, implementation: impl, review };
  }

  feedback = (review.issues.length ? review.issues : ["(reviewer requested changes without listing issues: " + review.summary + ")"])
    .map((issue, i) => (i + 1) + ". " + issue)
    .join("\n");
  log("Round " + round + ": " + (review.issues.length || "changes requested") + " issue(s) — looping back to implementation");
}

return {
  ok: false,
  rounds: round,
  error: "round cap reached without review approval",
  implementation: impl,
  lastIssues: feedback,
};