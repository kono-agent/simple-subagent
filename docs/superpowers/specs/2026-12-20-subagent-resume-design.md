# Subagent resume — design

Date: 2026-12-20
Status: proposed (rev 2: resume arg on dispatch, persistence, foreground ids)

## Intent

A subagent that has stopped (done, failed, or killed) can be resumed with a
follow-up prompt: a new nested pi run that reopens the child's existing pi
session via `--session <sessionId>`, so the child continues with its full
history instead of starting fresh. Resume is an optional `resume: <id>`
argument on the existing `subagent` tool. Dispatch ids survive pi restarts.

## Goals

- Resume any settled child — `done`, `failed`, `aborted` — via
  `subagent(prompt, resume: <id>)`.
- Every dispatch, foreground and background, gets a registry id (unified
  path); the id is returned in details for both.
- Id → session mapping persists in the parent session as pi custom entries
  (`pi.appendEntry`), so `resume` works after a pi restart (the child process
  is gone; its session file is not).
- Simplify/unify: one registry start path for all dispatches and resumes;
  one prompt-extraction helper.

## Non-goals

- Forking (pi's `--fork`), a separate `subagent_resume` tool.
- `subagent_wait`/`subagent_kill` across restarts: they stay in-memory;
  after a restart the child is dead anyway.
- Resume of a still-running child (errors, points at wait/kill).

## Constraints

- Pi CLI: `--session <full-id>` reopens the session in its working
  directory; the session header (`{"type":"session","id":...}`) is the first
  JSON-mode record, so the child's session id is capturable from the stream.
- Persistence rides pi's session custom entries: `pi.appendEntry(customType,
  data)` survives restarts and stays out of LLM context; rehydration walks
  `ctx.sessionManager.getBranch()` on `session_start` (docs: rebuild from
  getBranch, not every entry). Append-only: settle updates append a second
  entry; latest per id wins.
- No model/thinking/tools re-validation on resume: original childArgs are
  reused verbatim (validated at dispatch). `resume` may not be combined with
  `model`, `thinking`, or `tools` (error).

## Approach

Resume is a relaunch: `pi --mode json --session <sessionId> <original
childArgs> -p <follow-up>`. Alternatives considered: a separate
`subagent_resume` tool (rejected: user wants one dispatch surface), and
in-memory-only ids (rejected: must survive restarts).

### Changes

- **child-run.ts**: parse the session header record; add an `onSessionId`
  callback param to `runSubagent`; add `sessionId` to `SubagentDetails`.
- **subagent-registry.ts**: one start path used by foreground, background,
  and resume. Entry stores `sessionId`, `cwd`, `childArgs`. On collect, keep
  the entry but drop the result promise and mark it `collected` (a collected
  result is never handed out twice; `wait` on a collected entry errors
  "already collected; resume it instead"). `resume(id, prompt, ...)` re-arms
  the entry: same id, status `running`, fresh run with `--session` prepended.
  `killAll`/session_shutdown clears live entries.
- **Persistence (no new file)**: on launch, `pi.appendEntry("simple-subagent",
  {id, sessionId, cwd, childArgs, status, startedAt})`; on settle, append the
  updated status. On `session_start`, rehydrate the map from getBranch()
  custom entries (latest per id wins). Resume consults the in-memory registry
  first, then the rehydrated map (post-restart path).
- **subagent-tool.ts**: `subagent` gains optional `resume: <id>`; shared
  prompt-extraction helper. Resume path skips model validation, errors when
  combined with model/thinking/tools, acquires a gate slot like dispatch,
  and supports `background` exactly like dispatch. Foreground results and
  background acks both carry the id.
- **index.ts**: wire the appendEntry/rehydrate hooks (launch, settle,
  session_start) into the registry.
- **README.md**: document the `resume` arg and persistence.

### Decisions (builder may settle details, not these)

- Foreground dispatch registers in the registry like background (that is how
  it gets an id and stays resumable in-session).
- Collected entries are retained in memory (metadata only); the persisted
  map is per parent session and append-only (an id dispatched in session A
  is not resumable from session B — ids belong to their conversation).
- Resume of a killed child continues from its partial history — intended.

## Tests

Offline suite only (existing seams: `SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN`,
fake `run` in registry tests, fixture agent dir; plus a fake
appendEntry/getBranch seam for the entry store). Cover: session-id capture,
resume re-arms entry and reuses id, resume of running/unknown id errors,
resume falls back to rehydrated entries, wait-after-resume collects the new
result, foreground result carries an id, gate slot per resume.