# pi-plan-loop

> **Disclaimer:** This project was AI vibe-coded with Qwen 4. Expect rough edges;
> review the code before trusting it with anything important.

A Pi extension that puts the main agent into a **plan → approve → implement → review**
coding loop, orchestrated with the [`@tintinweb/pi-subagents`](https://www.npmjs.com/package/@tintinweb/pi-subagents)
extension (requires its `SubagentWorkflow` tool).

## The loop

1. **PLAN** — the main agent investigates (read-only) and writes a concise plan.
2. **APPROVE** — the main agent calls the `plan_approval` tool; you get a confirm dialog,
   and on rejection you can type what should change. No implementation happens without approval.
3. **IMPLEMENT + REVIEW** — on approval the main agent starts the
   `plan-implement-review` SubagentWorkflow, which:
   - runs an **implementer subagent** with the task + approved plan,
   - runs a **reviewer subagent** that inspects the real diff (and runs tests) and returns
     a structured verdict,
   - if the review finds must-fix issues, resumes the *same* implementer with the feedback
     and reviews again — looping until approved or the round cap (default 4, max 10) is hit.
4. **REPORT** — the main agent summarizes the outcome.

Trivial questions/one-line edits are skipped by the protocol.

## Install

```bash
# requires pi-subagents already installed
mkdir -p ~/.pi/agent/extensions/pi-plan-loop
cp -r index.ts workflows README.md ~/.pi/agent/extensions/pi-plan-loop/
```

Restart Pi (or `/reload`). On session start the extension installs the workflow script to
`~/.pi/agent/workflows/plan-implement-review.js` (rewritten when the bundled copy changes).

## Use

Set `PI_PLAN_LOOP=1` to start sessions with loop mode already on (handy for non-interactive `-p` runs where the command can't be used).

```
/planloop on
> add dark mode to the settings page
... main agent plans → you approve in a dialog → implement/review subagent loop runs ...
/planloop off
```

## Files

- `index.ts` — extension: `/planloop` command, `plan_approval` tool, system-prompt protocol injection, workflow installer.
- `workflows/plan-implement-review.js` — the deterministic workflow script (plain JS, no TypeScript).

## Tuning

- Round cap per run: the main agent passes `maxRounds` in the workflow args (clamped 1–10).
- Review strictness: edit the reviewer prompt in `workflows/plan-implement-review.js`.
- Protocol wording: edit `LOOP_PROTOCOL` in `index.ts`.