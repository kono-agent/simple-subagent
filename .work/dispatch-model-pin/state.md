# Feature state: session dispatch-model pin

Branch: `dispatch-model-pin` (worktree `.worktrees/dispatch-model-pin`)
Brief: `docs/superpowers/specs/2026-12-24-dispatch-model-pin-design.md`

## Decision record

- Owner (2026-12-24): hard pin (Design 2). When the session pin is set it
  overrides an explicit `model` argument; the dispatcher gets a **note** in
  the tool result that model selection was overridden this session — not an
  error. Pin unset → today's behavior (the model argument decides per
  dispatch).
- Owner (2026-12-24): "Proceed" — fifth `/parallel-subagents` menu item with
  a picker, session-scoped in-memory, no persistence.

## Design summary

- `dispatch-model.ts`: `createDispatchModel()` holder, null = unset.
- `subagent-tool.ts`: pin set → validate the pin (fail closed), it becomes the
  child model; a `model` argument that does not resolve to exactly the pin
  prepends the override note to the result (ack and foreground); `thinking`
  validates against the pin; resume untouched.
- `subagents-command.ts`: fifth item + second select (clear entry +
  scope-when-resolved / available-models candidates), set-time validation,
  menu title "Subagent settings:".
- `index.ts`: one holder shared by tool and command.

## Progress

- [x] Brief written; owner chose Design 2 + note-on-override and said proceed
- [x] `dispatch-model.ts` holder
- [x] Tool resolution + note
- [x] Command fifth item + picker
- [x] index.ts wiring
- [x] Tool descriptions + README
- [x] Tests (`dispatch-model.test.mjs`) — 23 new; full suite 146/146 green
      (main baseline 123)
- [x] Review pass — independent reviewer: **ship**, no blockers. Findings
      adjudicated:
  - minor: vacuous assertion in the hard-pin test (JSON.stringify needle
    can never match) — fixed: assert the child argv directly.
  - minor: two brief-promised note rules untested — added: unresolvable
    argument still gets the note (dispatch proceeds on the pin); the
    one-place level check does not apply while pinned.
  - minor: tool-side scoped-models gate for the pin untested — added
    (out-of-scope pin fails closed "not enabled").
  - nit: menu title untested — captured and asserted.
  - nit: EOF newlines — restored on subagents-command.ts (main's state),
    added to the new files.
  - nit: picker lists catalog models when enabledModels is configured
    with an empty scope — left as is: brief-specified, fails closed with
    an actionable error at set time (pinned by test).
- [x] Owner approval (2026-12-24, "merge") → merge to main, remove worktree