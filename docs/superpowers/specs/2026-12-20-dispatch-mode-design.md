# Design: session dispatch-mode toggle in /parallel-subagents

Date: 2026-12-20
Status: approved (with one change: the third menu item is a toggle, not a select)

## Intent and why

Long fan-out sessions block on every `subagent` dispatch because an omitted
`background` argument means foreground. A session-scoped toggle lets the
parent dispatch default to background instead, so dispatches return
immediately with the child id and results are collected with
`subagent_wait`. Default behavior is unchanged: foreground.

## Goals

- `/parallel-subagents` gains a third menu item that toggles the session's
  default dispatch mode between foreground and background.
- Omitted `background` on a dispatch (new or resume) follows the session
  mode; an explicit `background` argument always wins.
- Default is foreground; nothing is persisted.

## Non-goals

- No persisted default (no write to `subagents.json`).
- No change to the parallelism cap, gate, registry, or the wait/kill tools.

## Approaches

- **Session-scoped in-memory holder (chosen).** Mirrors the existing
  `SessionCap` pattern: a tiny `createDispatchMode()` with `get()/set()`,
  null meaning foreground. Matches "the session's default" in the request
  and needs no file I/O or restart semantics.
- **Persisted to `subagents.json`.** Rejected: the request says "session's
  default"; a persisted mode would change behavior of every future session
  silently.
- **Tool reads the mode from the gate/cap module.** Rejected: dispatch mode
  is not parallelism; a separate module keeps the repo's one-concern-per-file
  granularity.

## The how they decided

- The third menu item is a **toggle**: selecting it flips the mode and
  notifies the new value immediately. No second select or input step.
- Session-only scope (above).

## Design

1. **New module `dispatch-mode.ts`**: `createDispatchMode()` returning
   `{ get(): boolean | null; set(b: boolean | null): void }`, starting null.
2. **`subagent-tool.ts`**: `createSubagentTool(gate, registry, dispatchMode)`.
   Effective mode is `params.background ?? dispatchMode.get() ?? false`,
   applied in both the new-dispatch and resume paths. The `background`
   parameter description says omitted follows the session default.
3. **`subagents-command.ts`**: third menu item "Default dispatch mode
   (current: foreground|background)"; selecting it toggles the session mode
   and notifies. The no-UI branch reports parallelism and dispatch mode.
4. **`index.ts`**: create the mode holder, pass it to the tool and command.
5. **README**: document the toggle and the omitted-`background` semantics.

## Tests

- Command: toggle flips the mode and notifies; no-UI branch reports it.
- Tool: omitted `background` follows the session mode (background returns
  an ack with id; foreground blocks for the result); explicit `background:
  false` overrides a background default; resume path honors the same
  fallback.

## Left to the builder

- Exact notify wording; test file placement following the existing
  `*.test.mjs` convention.