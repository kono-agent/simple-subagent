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
  throw all carry the id. Review extended it to the two tool-layer
  background-abort throws for the same reason (uniformity: every message
  about a specific child names that child).

## Non-goals

- Footer/running-status changes (the footer stays an aggregate count).
- `details.id` on `subagent_wait`-collected results: the collected result's
  text names the id (child-run), but `details.id` is set by the tool layer on
  acks and foreground results only. Pre-existing gap; the dispatcher already
  knows the id from the ack. Follow-up candidate.

## Design

The id is minted by the registry (`sub-<n>-<ts>`) and the result text is
built by `runSubagent`; the registry already knows the id when it starts the
run. So: pass the id into `runSubagent` and name it in the four result
surfaces:

- `Subagent <id> completed in Xs (T turns, exit 0).`
- `Subagent <id> failed (exit N, Xs, T turns): …`
- `Failed to start subagent <id>: …`
- `Subagent <id> aborted: the turn was cancelled and the subagent was killed.`

Plus the tool layer's two background-abort throws (review finding): they fire
*before* their ack, so a cancelled background dispatch otherwise shows an
anonymous abort with no id ever acked. Both now read
`Subagent <id> aborted: …`.

Rejected alternative: rewriting the result text in `subagent-tool.ts` after
`await handle.result` (and again on the resume path). That bolts the id on at
the tool boundary, duplicates the string surgery across two paths, and leaves
background-collected results anonymous. Passing the id through the registry
keeps one invariant at one boundary, and foreground dispatch, foreground
resume, and `subagent_wait` collection all name their child for free.

`details.id` already existed on acks and foreground results; this feature
adds the id to the model-facing text. README gets one sentence; tool
descriptions unchanged (the id is now self-evident in the result). The stale
`SubagentDetails.id` doc comment ("set only on a background dispatch ack")
is fixed — this feature is exactly about that contract.

## Progress

- [x] Brief written
- [x] `child-run.ts`: id parameter + four result surfaces
- [x] `subagent-registry.ts`: pass the id at both run call sites (launch, resume re-arm)
- [x] Tests: foreground result text names the id; failure path names the id;
      registry hands the id to `run` (launch + resume); abort throw names the
      id (hanging fake child) — suite green (main baseline 146)
- [x] README sentence
- [x] Review pass — independent reviewer: **ship**, no blockers. Findings
      adjudicated:
  - minor: README overclaimed "every abort line names the child" while the
    two tool-layer throws did not — adopted the reviewer's better option:
    both throws now carry `${handle.id}` (in scope at both sites), so the
    README is true as written.
  - minor: spawn-error and abort surfaces untested — abort surface now
    pinned (hanging fake child + aborted signal); spawn-error line is not
    injectable offline (a spawn failure needs an ENOENT exec path, and the
    child re-execs this very file) — deliberate gap, mechanical template.
  - nit: stale `SubagentDetails.id` doc comment — fixed.
  - nit: non-goal rationale above was factually wrong (the throws preempt
    their acks) — corrected in this file; the fix made it moot.
  - nit: historical plan doc describes the old 7-param signature — left as
    is (historical).
- [x] Owner approval (2026-12-25, "merge") → merge to main, remove worktree