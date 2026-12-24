# Design: session dispatch-model pin

Date: 2026-12-24
Status: owner chose the hard-pin approach with a note-on-override (2026-12-24) and said proceed

## Intent and why

Today a dispatch's model is decided solely by the per-dispatch `model` tool
argument: the parent model chooses each call, and an omitted argument leaves
the child to resolve its own default. The owner wants a session-level pin —
"a setting that would allow me to select the specific model that dispatches
would use this session. Or allow model to select by itself if not set."

Owner ruling (2026-12-24): when the pin is set it is a **hard override** —
the pin wins over an explicit `model` argument, and the dispatcher (the parent
model) gets a **note** in the tool result that model selection was overridden
this session. Not an error: an error would break a dispatch that merely
carried a habit-level `model` argument and waste a call.

## Goals

- A session-scoped dispatch-model pin, set and cleared through a fifth
  `/parallel-subagents` menu item with a picker of the models the validator
  accepts.
- Pin set: every new dispatch runs the pin. An explicit `model` argument is
  overridden, and the dispatcher is noted in the tool result when that
  happens.
- Pin unset: today's behavior, unchanged — the `model` argument decides per
  dispatch; omitted leaves the child's own default.
- The pin goes through the same model-policy validation as the `model`
  argument (fail closed on a broken config or a pin that is no longer valid).
- Bare `thinking` (no `model` argument) validates against the resolved
  dispatch model: the pin when set, the argument's resolved model when given,
  else the session model.

## Non-goals

- No persistence: session-scoped and in-memory, like the dispatch mode.
  Nothing is written to `subagents.json` or `settings.json`.
- No thinking-level pin: the pin is a bare `provider/id`. Per-dispatch levels
  stay the `thinking` argument's job.
- No effect on `resume`: a resumed child reuses its original configuration;
  the pin applies to new dispatches only.
- No change to the cap, gate, registry, or the wait/kill tools.

## Anti-goals

- The pin does not error on a conflicting `model` argument (owner ruling:
  note, not error).
- The pin is not inferred from the session model, the provider, or the
  cloud-parent toggle; the holder is the sole source of truth.

## Approaches

- **Soft default** (`params.model ?? pin ?? child default`): the pin fills
  the omitted case and an explicit argument still wins. Rejected by the
  owner: the pin must be a guarantee, not a default the dispatcher can route
  around by always passing `model`.
- **Hard pin, error on conflict**: rejected by the owner — the dispatcher
  gets a note instead of an error.
- **Persisted pin** (`settings.json` / `subagents.json`): rejected — the
  request says "this session".

## Design

1. **New module `dispatch-model.ts`**: `createDispatchModel()` returning
   `{ get(): string | null; set(model: string | null): void }`, starting
   null. Mirrors `dispatch-mode.ts`; no file I/O.
2. **`subagent-tool.ts`**: `createSubagentTool(gate, registry, dispatchMode,
   dispatchModel = createDispatchModel())` — an optional fourth parameter,
   the cloud-parent feature's precedent for leaving existing call sites
   untouched. New-dispatch model resolution:
   - **Pin set**: validate the pin with `validateModel` against the agent-dir
     config (config error or an invalid pin → error result, fail closed). The
     pin becomes the child model.
     - With a `model` argument: resolve the argument with the same validator.
       If it resolves to exactly the pin, nothing was overridden → no note.
       Otherwise the result carries the note:
       `Note: this session pins dispatches to '<pin>' (set via
       /parallel-subagents); the requested model '<arg>' was not used.`
       The note is prepended as a text part to the tool result content — both
       the background ack and the foreground result.
     - With `thinking`: the level validates against the pin (the child will
       run the pin), not the session model. The argument's `:level`-plus-
       `thinking` "one place" check does not apply: the argument is inert
       while the pin is set.
   - **Pin unset**: the existing argument/bare-thinking logic, unchanged.
   - The resume path is untouched; the pin is never consulted there.
3. **`subagents-command.ts`**: fifth menu item "Dispatch model (current:
   `<pin>` | model chooses)". Selecting it opens a second select:
   "Let the model choose (no pin)" plus the candidates — the session scope
   when pi resolved one, else the agent config's available models. A picked
   model is validated with `validateModel` before the pin is set; a failed
   validation notifies the error and sets nothing. Selecting the clear entry
   clears the pin. A config error notifies and opens no picker. The no-UI
   branch's notify reports the pin state. The menu title becomes
   "Subagent settings:" — the menu has outgrown "parallelism".
4. **`index.ts`**: one holder, passed to both the tool and the command.
5. **Tool descriptions**: the `model` and `thinking` parameter descriptions
   and the tool description mention that a session pin takes precedence.
6. **README**: the fifth menu item, the `model` row, and a governance bullet
   "Dispatch-model pin".

## Tests

New file `dispatch-model.test.mjs` — the feature's territory:

- Holder: starts null, round-trips set/get, `set(null)` clears.
- Tool, no-spawn (offline guard): an invalid pin fails closed naming the
  allowed set; a broken config fails closed; bare `thinking` validates
  against the pin (a level the pin's model does not declare errors, proving
  the target is the pin, not the session model); a valid pin with no argument
  reaches the spawn guard; a pin (even an invalid one) does not touch the
  resume path.
- Tool, fake child (self re-exec echoing its argv, the foreground regression's
  pattern): the pin reaches the child's `--model`; a conflicting argument
  produces the note and the pin in the child argv; an argument resolving to
  exactly the pin produces no note; the background ack carries the note.
- Command: the fifth item's label reports the current pin; the picker lists
  the scope when pi resolved one and the available models otherwise; picking
  a model sets the pin and notifies; the clear entry clears; canceling sets
  nothing; a validation failure notifies and sets nothing; a config error
  notifies and opens no picker; the no-UI notify reports the pin; the command
  description names the dispatch model.

## Left to the builder

- Exact note/notify wording; the note is prepended (owner-visible first
  thing the dispatcher reads).