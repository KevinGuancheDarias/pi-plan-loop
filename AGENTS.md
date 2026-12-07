# AGENTS.md

Guidance for AI agents (and humans) working on this extension.

## What this is

A single-file Pi extension (`index.ts`) plus one SubagentWorkflow script
(`workflows/plan-implement-review.js`) that together implement a
**plan → approve → implement → review** coding loop on top of the
`@tintinweb/pi-subagents` extension.

Before changing anything, read `README.md` — it explains the loop and the
install model.

## Hard constraints

These are load-bearing; violating them breaks the extension at runtime.

1. **Workflow scripts are plain JavaScript, not TypeScript.** The
   `workflows/*.js` files are passed to Pi's SubagentWorkflow runtime as
   script source. Type annotations, interfaces, and generics fail to parse.
2. **`export const meta = {...}` must be a pure literal** — no variables,
   function calls, spreads, or template interpolation.
3. **Workflow scripts run inside an async function body**: top-level `await`
   and `return` are legal there, but `node --check` on the raw file will
   (correctly) complain. To syntax-check, wrap the body:
   ```bash
   { echo 'async function __body() {'; sed 's/^export const meta/const meta/' workflows/plan-implement-review.js; echo '}'; } > /tmp/check.mjs && node --check /tmp/check.mjs
   ```
4. **No `Date.now()`, no `Math.random()`, no argless `new Date()`, no
   `eval`/`Function`, no filesystem/Node APIs in workflow scripts** — they
   throw in the workflow runtime (they would break resume caching). Pass
   timestamps via `args` instead.
5. **`agent({ resume })` cannot be combined with `schema`**, `model`,
   `effort`, `gate`, `isolation`, `disallowedTools`, or `agentType`. The
   implementer round-1 call uses a schema; resumed rounds must not.
6. **Extension imports**: only from `@earendil-works/pi-coding-agent`,
   `typebox`, and Node built-ins. Do not add npm dependencies — the
   extension is deliberately single-file plus one bundled JS asset.

## Extension conventions (index.ts)

- Loop-mode state is a closure variable; `session_start` resets it from the
  `PI_PLAN_LOOP` env var. Keep that behavior — print/RPC runs rely on the
  env var because slash commands need a TUI.
- The system-prompt protocol is injected by mutating
  `event.systemPromptOptions.promptGuidelines` in `before_agent_start`
  (cache-friendly patching). Do not replace the whole system prompt.
- `plan_approval` must keep the no-UI fallback (`ctx.hasUI === false` →
  auto-approve **with a warning in the result**), so `-p` runs still work.
- The workflow installer (`installWorkflow`) must stay idempotent: compare
  content, rewrite only on change.

## Testing

There is no test suite. Verify changes with:

1. Syntax check the workflow script (snippet in constraint 3 above).
2. Load check: `pi -e ./index.ts -p "Reply with exactly: OK"` from any
   directory (ignore the unrelated `remote-pi` package.json warning).
3. E2E (costs API calls, uses a model): in a throwaway directory —
   ```bash
   mkdir -p /tmp/plan-loop-e2e && cd /tmp/plan-loop-e2e
   PI_PLAN_LOOP=1 pi --no-session -p "Task: <small self-contained coding task with tests>"
   ```
   Success = the main agent calls `plan_approval`, runs the
   `plan-implement-review` workflow, and the task files actually appear and
   pass. Re-run with a task that forces a review rejection (or temporarily
   tighten the reviewer prompt) to exercise the fix loop.

## Releasing / installing

- Dev install: copy `index.ts`, `workflows/`, `README.md` into
  `~/.pi/agent/extensions/pi-plan-loop/`, then `/reload` or restart Pi.
- The workflow is auto-installed to `<agent dir>/workflows/` on session
  start; never commit that installed copy, it is generated.
- Requires `@tintinweb/pi-subagents`; the injected protocol tells the agent
  to say so if it is missing. Do not remove that guard.