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
- [x] Tests (`dispatch-model.test.mjs`) — 20 new; full suite 143/143 green
      (main baseline 123)
- [ ] Review pass
- [ ] Owner approval → merge to main, remove worktree