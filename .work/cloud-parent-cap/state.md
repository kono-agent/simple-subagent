# Feature state: cloud-parent cap exemption

Branch: `cloud-parent-cap` (worktree `.worktrees/cloud-parent-cap`)
Brief: `docs/superpowers/specs/2026-12-24-cloud-parent-cap-design.md`

## Decision record

- Owner (2026-12-24): one cloud parent dispatches local subagents; a
  `settings.json` toggle (`subagentCloudParent`) is the sole source of
  truth for "parent is cloud"; when on, the cap does not count the parent.
- Owner approved the brief (2026-12-24), including the builder judgment
  calls: key name `subagentCloudParent`, notify clause in
  `/parallel-subagents`, fail-closed-to-off on corrupt settings, and
  parking (not erroring) a dispatch that finds the cap full.

## Design summary

- `readCloudParent()` in `agent-config.ts`: strict `=== true`, else false.
- `createParallelismGate(capacity, parentCounts = () => true)`: `used()`
  and the yield branch consult `parentCounts()`; toggle on → parent holds
  no slot, full cap parks dispatches.
- `index.ts` wires `parentCounts: () => !readCloudParent()`.
- Command notifies gain a children-only clause when the toggle is on.

## Progress

- [x] Brief written and approved
- [x] `readCloudParent()` in agent-config.ts
- [x] Gate `parentCounts` parameter
- [x] index.ts wiring
- [x] Command notify clause
- [x] README governance update
- [x] Tests (gate, toggle read, composition, command, yield-flip) — 7 new
- [x] Full suite green (118/118)
- [x] Review pass — independent reviewer: ship; findings adjudicated:
  - minor: yield-survives-a-flip test added (parked-first + resume
    resolution pinned).
  - nit: one `parentCounts()` snapshot per acquire attempt — whether the
    parent holds a slot is one fact per decision; `parentHolds`/`occupiedBy`
    share one formula.
  - nit: composition test pinned to index.ts wiring by comment.
  - nit: EOF newline added to subagents-command.ts.
- [x] Owner approval (2026-12-24, "merge") → merge to main, remove worktree

## Notes

- Pre-refactor suite baseline: 111 tests green before any edit.
- `createParallelismGate`'s second parameter is optional (default
  `() => true`); existing call sites in the other suites are untouched.