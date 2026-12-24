# Design: cloud-parent cap exemption via a settings toggle

Date: 2026-12-24
Status: approved (owner, 2026-12-24)

## Intent and why

The target setup is one cloud parent model dispatching local subagents.
Today the parallelism cap counts every session alike: the parent holds one
slot while its turn is active, and each child a slot. For a cloud parent
that wastes a slot — the parent's turn is one API stream that pi already
retries and paces, while the scarce resource is local compute running the
children. The owner wants an explicit statement, not inference: when the
toggle says the parent session is cloud, the cap must not count the parent
when limiting dispatches.

## Goals

- A boolean toggle in the agent dir's `settings.json`
  (`subagentCloudParent`) — the only source of truth for whether the parent
  session is considered cloud. No inference from provider, baseUrl, or
  anything else.
- When on: the cap counts children only. Cap N = N concurrent subagents;
  the parent's active turn occupies no slot and never yields.
- Default (off) behavior is unchanged.

## Non-goals

- No per-child-class accounting: children's models do not affect the cap.
- No cloud/local detection of any kind.
- No changes to wait/kill/registry, the cap file format, or yield semantics
  when the toggle is off.
- No per-session scope: the toggle answers for every session loading the
  extension in that agent dir. Children load the extension but can never
  dispatch (tools excluded), so it has no child-side effect.

## Anti-goals

- No new config file; the toggle rides the existing `settings.json` the
  extension already reads (`enabledModels`). Pi tolerates and
  merge-preserves unknown settings keys, so a custom key is safe.
- No auto-detection heuristics, ever — the owner ruled the toggle the sole
  source of truth.

## Approaches

- **Gate takes a `parentCounts` function (chosen).**
  `createParallelismGate(capacity, parentCounts = () => true)`. The gate
  stays policy-free: it asks "does the parent count?" at every decision
  point and config answers. Optional second argument, so every existing
  call site (tests, command harness) is untouched. `used()` and the yield
  branch consult it; the wiring in `index.ts` is
  `parentCounts: () => !readCloudParent()`.
- **Fold the toggle into `setParentActive(!readCloudParent())` at
  `agent_start`.** Rejected: zero gate changes, but the toggle would go
  stale mid-turn and `setParentActive`'s meaning gets overloaded ("active"
  silently becomes "active and counted").

## The how they decided

- Toggle read lives in `agent-config.ts`, the module that owns
  `settings.json` reads: `readCloudParent(): boolean`, reading only
  `settings.json` (light, per-decision — the same cadence as
  `readParallelism()` reading the cap file per `capacity()` call).
- Strictly `=== true` turns it on; missing file, missing key, `false`,
  wrong type, or parse failure → `false`. Fail closed to today's behavior;
  a broken `settings.json` is already surfaced loudly by the model-policy
  path (`configError`), so the toggle adds no error surface.
- A dispatch finding the cap full with the toggle on **parks** until a
  child releases — the same as today's parked-dispatch path. There is no
  parent slot to yield, so parking is the only honest option.
- A settings flip does not `wake()` parked acquires — same as external
  edits to `subagents.json` today; a parked dispatch unblocks at the next
  child release. No new wake machinery.
- `/parallel-subagents` reports the state: when the toggle is on, the
  notify gains a clause that the cap counts children only. Read-only
  reporting; no new menu item.

## Design

1. **`agent-config.ts`**: `readCloudParent(): boolean` — reads
   `settings.json` via the existing `readJsonFile`, returns `true` only for
   a literal `true` under `subagentCloudParent`; every other case
   (missing, unreadable, unparsable, wrong type) is `false`.
2. **`subagent-parallelism.ts`**:
   `createParallelismGate(capacity: () => number, parentCounts: () => boolean = () => true)`.
   - `used()` = active children + (parent active ∧ not yielded ∧
     `parentCounts()` ? 1 : 0).
   - `acquire()`'s yield branch additionally requires `parentCounts()`;
     with the parent not counting, a full cap parks the dispatch.
   - `setParentActive`, `wake`, and the release/resume closures are
     unchanged. Doc comments updated: the parent holds a slot while its
     turn is active *when the parent counts*.
3. **`index.ts`**: wire `parentCounts: () => !readCloudParent()`; update
   the "cap counts the parent as one slot" comment.
4. **`subagents-command.ts`**: when `readCloudParent()` is true, the
   no-UI notify and the cap-set notifies gain a clause: the cap counts
   children only; the parent holds no slot.
5. **README**: Governance → Parallelism cap: document the toggle, where
   it lives, the fail direction, and the effect.

## Tests

All offline; the existing suite must stay green.

- Gate with `parentCounts: () => false` and an active parent: cap N admits
  N children (`used()` = N, parent free); the N+1th parks; a release admits
  it; no yielding acquire is ever produced (admitted acquires resume
  immediately).
- Flipping the `parentCounts` closure mid-session: `used()` follows.
- `readCloudParent`: `true` / missing file / missing key / `false` / wrong
  type / corrupt JSON.
- Composition: a gate wired exactly as `index.ts` wires it, toggle on →
  an active parent consumes no slot.
- Command: with the toggle on, the notify mentions the children-only cap.

## Left to the builder

- Exact notify wording; test placement following the existing
  `*.test.mjs` convention (gate + toggle tests in
  `subagent-parallelism.test.mjs`, which owns the gate and the fixture
  agent dir).

## Follow-up (2026-12-24): the toggle on the settings command

The owner asked for the toggle on the extension's settings command.
`/parallel-subagents` gained a fourth menu item — "Treat the parent
session as cloud (current: on/off)" — that flips `subagentCloudParent`
through a new `writeCloudParent()` in `agent-config.ts`. The write merges
into the existing `settings.json` (pi's keys survive; pi merge-preserves
unknown keys on its own writes) and refuses — naming the file, changing
nothing — when the file is unparsable, a non-object JSON value, or an
array (a spread would turn indices into keys). settings.json remains the
sole source of truth; the command is a surface for it, not a second state.
No `gate.wake()` after the flip: a parked dispatch can never become
admissible by a toggle flip alone (a full cap with a counting parent
yields rather than parks), and the gate reads the toggle live at every
attempt.