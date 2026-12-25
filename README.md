# simple-subagent

A standalone [pi](https://github.com/earendil-works/pi) extension that adds a
`subagent` tool: it dispatches a fresh, nested `pi` process that receives a
task prompt and works autonomously until it is done. The subagent sees the
working directory (including `AGENTS.md`) but not the parent conversation.

Extracted from the pstack fork's governed extension; this package keeps the
subagent tool, its background registry, the parallelism cap, and the model
policy, and drops the rest of pstack (the `/loop` state machine, the package
collision check, and the pstack-specific naming).

## Install

Add the package to pi's `packages` list in your settings, or load it from a
project:

```json
{
  "packages": ["path/to/simple-subagent"]
}
```

## Tools

### `subagent`

Run a subagent. Parameters:

| name | type | meaning |
| --- | --- | --- |
| `prompt` | string | Task for the subagent. |
| `prompt_file` | string | Alternative to `prompt`: path of a file whose contents are the task prompt. |
| `model` | string | Model for the subagent, e.g. `local-llm/qwen4-35b-a3b` or with a pinned thinking level `local-llm/qwen4-35b-a3b:xhigh`. Must be within the configured models; omitted means the session default. While a session dispatch-model pin is set (`/parallel-subagents`, fifth item), the pin wins: the argument is overridden and the result notes it. |
| `thinking` | string | Thinking level for the subagent; must be a level the target model declares. The target is the session pin when set, else the `model` argument's resolved model, else the session model. Cannot be combined with a `:level` suffix in `model`. |
| `tools` | string | Comma-separated tool allowlist for the child (e.g. `read,bash,edit,write`). `grep`/`find` are always stripped, and the child never receives the subagent tools; omitted means the child's default tool set. |
| `background` | boolean | True returns immediately with the child's id while it runs in the background; collect the result with `subagent_wait`. False blocks until the child finishes; omitted follows the session default (foreground unless `/parallel-subagents` toggled it). |
| `resume` | string | Resume a stopped subagent by id: relaunches it with its pi session reopened, so it continues with its full history. The prompt is the follow-up task. Cannot be combined with `model`/`thinking`/`tools`; the resumed child reuses its original configuration. Works after a pi restart: dispatch ids persist as session custom entries. |

Every child-run output names its id — the background ack, the foreground result's header, and the failure and abort lines — so any child can be resumed with `resume`.

### `subagent_wait`

Wait for a background subagent to finish and return its full result. Omit
`id` to collect the first finished child, else wait for the first running
child; pass `id` to wait for that one. Aborting the wait unblocks it without
killing the child.

### `subagent_kill`

Kill a running background subagent by id. A settled child is not killed;
collect it with `subagent_wait` instead.

## Command

`/parallel-subagents` sets how many subagents run at once (1 = sequential). It offers a
current-session override and a persisted default (written to
`<agent dir>/subagents.json`). A third menu item toggles the session's default
dispatch mode between foreground and background: with it on, an omitted
`background` argument dispatches in the background; that toggle is
session-scoped and not persisted. A fourth menu item toggles
`subagentCloudParent` itself, writing it to the agent dir's `settings.json`
(persisted, every session). When the cloud-parent toggle is on, the notices
note that the cap counts subagents only. A fifth menu item pins the session's
dispatch model: a picker lists the models the dispatch validator accepts (the
session scope when pi resolved one), plus an entry to let the model choose
again. While a pin is set, every new dispatch runs it — an explicit `model`
argument is overridden and the dispatcher is noted in the result. The pin is
session-scoped and not persisted.

## Governance

- **Model policy.** `model` and `thinking` are validated against the agent
  dir's `models.json` / `settings.json` before the child is spawned; a broken
  config file fails closed with an actionable error naming the file.
- **Dispatch-model pin.** A session-scoped pin (`/parallel-subagents`, fifth
  item) selects the model every new dispatch runs. It goes through the same
  model-policy validation as the `model` argument — at set time and again at
  dispatch time, failing closed on a broken config or a pin that is no longer
  valid. While the pin is set it overrides an explicit `model` argument; the
  dispatcher is noted in the result when an argument is overridden, and bare
  `thinking` validates against the pin. `resume` is unaffected: a resumed
  child reuses its original configuration. The pin is in-memory and dies with
  the session.
- **Parallelism cap.** A counting semaphore over the configured cap. The
  parent occupies one slot while its turn is active; a dispatch that finds the
  cap full makes the parent yield its slot to the child.
- **Cloud-parent cap exemption.** When the parent session runs a cloud
  model and the subagents run locally, set `subagentCloudParent: true` in
  the agent dir's `settings.json`: the cap then counts subagents only —
  the parent holds no slot and never yields, and a dispatch that finds the
  cap full parks until a subagent finishes. The toggle is the sole source
  of truth for cloud-ness; nothing is inferred from the provider or the
  model. Anything other than a literal `true` — a missing key, `false`, or
  an unparsable file — counts the parent, the default behavior.
  `/parallel-subagents` toggles it as well (its fourth menu item); the
  command merges into `settings.json` and refuses, naming the file and
  changing nothing, when the file cannot be merged.
- **Nested-pi guard.** A `pi -p` / `pi --print` run issued through `bash` is
  blocked and pointed back at the `subagent` tool. In a session without the
  subagent tool (a child, or one whose dispatch tools were excluded), the
  block says the session cannot dispatch instead of naming the absent tool.
- **One-level hierarchy.** Children never receive the dispatch tools. Every
  child invocation carries `--exclude-tools` naming exactly the tools the
  extension registers (`subagent`, `subagent_wait`, `subagent_kill`); pi
  applies the denylist after all other selection options and never registers
  an excluded tool, so no path — the child's default set, `defaultTools`, or
  an explicit `tools` list — can hand them down.

## Test seams

- `SIMPLE_SUBAGENT_AGENT_DIR` overrides the agent dir the governance reads
  come from (defaults to pi's agent dir).
- `SIMPLE_SUBAGENT_OFFLINE_NO_SPAWN` makes `execute()` refuse to spawn a
  child, so the offline suite fails cleanly instead of running a real nested
  pi.

## Tests

Offline, no real child is spawned. Run from this directory:

```sh
node --test index.test.mjs subagent-registry.test.mjs subagent-parallelism.test.mjs \
  subagent-foreground.test.mjs child-run-footer.test.mjs abort-race.test.mjs \
  dispatch-mode.test.mjs dispatch-model.test.mjs lib.test.ts
```