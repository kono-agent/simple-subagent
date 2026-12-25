# Feature state: foreground dispatch shows the agent id

Branch: `foreground-dispatch-id` (worktree `.worktrees/foreground-dispatch-id`)
Brief: this file (small feature; no separate spec doc).

## Request

Owner (2026-12-25): "Make foreground dispatch show the agent id".

## Goals

- A foreground `subagent` dispatch's result — the text the dispatcher model
  reads — names the child's id, so the child can be resumed later without
  digging into `details` (which the model never sees).
- The invariant "every child-run output names its child" holds once, at the
  source: the header, the failure line, the spawn-error line, and the abort
  throw all carry the id.

## Non-goals

- Footer/running-status changes (the footer stays an aggregate count).
- The tool layer's two background-abort throw messages already fire on turn
  cancellation after an ack named the id; leaving them as they are keeps the
  change at the child-run boundary. (Revisit only if the owner wants uniform
  cancellation messages.)

## Design

The id is minted by the registry (`sub-<n>-<ts>`) and the result text is
built by `runSubagent`; the registry already knows the id when it starts the
run. So: pass the id into `runSubagent` and name it in the four result
surfaces:

- `Subagent <id> completed in Xs (T turns, exit 0).`
- `Subagent <id> failed (exit N, Xs, T turns): …`
- `Failed to start subagent <id>: …`
- `Subagent <id> aborted: the turn was cancelled and the subagent was killed.`

Rejected alternative: rewriting the result text in `subagent-tool.ts` after
`await handle.result` (and again on the resume path). That bolts the id on at
the tool boundary, duplicates the string surgery across two paths, and leaves
background-collected results anonymous. Passing the id through the registry
keeps one invariant at one boundary, and foreground dispatch, foreground
resume, and `subagent_wait` collection all name their child for free.

`details.id` already exists on every foreground result; this adds it to the
model-facing text. README gets one sentence; tool descriptions unchanged (the
id is now self-evident in the result).

## Progress

- [x] Brief written
- [x] `child-run.ts`: id parameter + four result surfaces
- [x] `subagent-registry.ts`: pass the id at both run call sites (launch, resume re-arm)
- [x] Tests: foreground result text names the id; failure path names the id;
      registry hands the id to `run` (launch + resume) — suite 148/148 green
      (main baseline 146)
- [x] README sentence
- [ ] Review pass; owner approval → merge