// Unit tests for lib.ts — the package's pure subagent logic.
// Run from the simple-subagent directory: node --test lib.test.ts

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  stripUngovernedTools,
  parseModelSpec,
  validateModel,
  buildChildArgs,
  DISPATCH_TOOLS,
} from "./lib.ts";

describe("stripUngovernedTools", () => {
  test("strips grep and find, preserving the order of the rest", () => {
    assert.equal(stripUngovernedTools("read,grep,find,ls"), "read,ls");
  });

  test("strips grep and find when they are the trailing entries", () => {
    assert.equal(stripUngovernedTools("read,grep,find"), "read");
  });

  test("leaves a csv with no ungoverned tools untouched", () => {
    assert.equal(stripUngovernedTools("read,bash,ls"), "read,bash,ls");
  });

  test("maps the empty csv to the empty csv", () => {
    assert.equal(stripUngovernedTools(""), "");
  });
});

describe("parseModelSpec", () => {
  test("splits provider, id, and thinking level", () => {
    assert.deepEqual(parseModelSpec("local-llm/qwen4-35b-a3b:xhigh"), {
      provider: "local-llm",
      id: "qwen4-35b-a3b",
      level: "xhigh",
    });
  });

  test("accepts a bare id with no provider or level", () => {
    assert.deepEqual(parseModelSpec("qwen3.8-27b"), {
      provider: null,
      id: "qwen3.8-27b",
      level: null,
    });
  });
});

describe("validateModel", () => {
  const availableModels = ["local-llm/qwen4-35b-a3b", "local-llm/qwen3.8-27b"];
  const levelsFor = () => ["xhigh", "high"];

  test("accepts an available model at a declared level", () => {
    const result = validateModel("local-llm/qwen4-35b-a3b:xhigh", {
      availableModels,
      enabledModels: [],
      scopedModels: [],
      levelsFor,
    });
    assert.deepEqual(result, {
      ok: true,
      childModel: "local-llm/qwen4-35b-a3b:xhigh",
    });
  });

  test("rejects an unconfigured model and names the allowed set", () => {
    const result = validateModel("claude-opus-5-5-xhigh-fast", {
      availableModels,
      enabledModels: [],
      scopedModels: [],
      levelsFor,
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable: ok asserted false above");
    assert.ok(result.error.includes("not available"), result.error);
    assert.ok(result.error.includes("claude-opus-5-5-xhigh-fast"), result.error);
    assert.ok(result.error.includes("local-llm/qwen4-35b-a3b"), result.error);
    assert.ok(result.error.includes("local-llm/qwen3.8-27b"), result.error);
  });

  test("rejects an undeclared thinking level and names the available levels", () => {
    const result = validateModel("local-llm/qwen4-35b-a3b:medium", {
      availableModels,
      enabledModels: [],
      scopedModels: [],
      levelsFor,
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable: ok asserted false above");
    assert.ok(result.error.includes("xhigh"), result.error);
    assert.ok(result.error.includes("high"), result.error);
  });

  // Finding 6 replaced the pattern re-match with the session's resolved
  // scope: a model pi did not scope is "not enabled", and the error names
  // the enabled set, not the raw patterns.
  test("rejects a model outside the session's resolved scope and names the enabled models", () => {
    const result = validateModel("local-llm/qwen3.8-27b", {
      availableModels,
      enabledModels: ["local-llm/qwen4-*"],
      scopedModels: ["local-llm/qwen4-35b-a3b"],
      levelsFor,
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable: ok asserted false above");
    assert.ok(result.error.includes("local-llm/qwen3.8-27b"), result.error);
    assert.ok(result.error.includes("not enabled"), result.error);
    assert.ok(result.error.includes("local-llm/qwen4-35b-a3b"), result.error);
  });
});

// Interrogate finding 6 (2026-12-08): the enabledModels gate must speak
// pi's --models dialect. The fork no longer re-matches the configured
// patterns (matchModelPattern was a narrower dialect than pi's: exact-or-*,
// case-sensitive, full provider/id only). pi resolves enabledModels itself
// (resolveModelScopeFromModels) and exposes the resolved set live as
// ctx.scopedModels; the gate decides membership against that scope. A
// pi-valid pattern (here a case-differing glob) that pi scopes the target
// under must enable it.
describe("validateModel enabledModels gate (finding 6)", () => {
  const availableModels = ["local-llm/qwen4-35b-a3b", "local-llm/qwen3.8-27b"];
  const levelsFor = () => ["xhigh", "high"];

  test("trusts pi's resolved scope over the configured pattern", () => {
    const result = validateModel("local-llm/qwen4-35b-a3b", {
      availableModels,
      enabledModels: ["Local-LLM/*"],
      scopedModels: ["local-llm/qwen4-35b-a3b"],
      levelsFor,
    });
    assert.deepEqual(result, { ok: true, childModel: "local-llm/qwen4-35b-a3b" });
  });

  test("gates on the scope alone when no patterns are configured (--models flag)", () => {
    const scoped = { availableModels, enabledModels: [], scopedModels: ["local-llm/qwen4-35b-a3b"], levelsFor };
    assert.deepEqual(validateModel("local-llm/qwen4-35b-a3b", scoped), {
      ok: true,
      childModel: "local-llm/qwen4-35b-a3b",
    });
    const rejected = validateModel("local-llm/qwen3.8-27b", scoped);
    assert.equal(rejected.ok, false);
    if (rejected.ok) throw new Error("unreachable: ok asserted false above");
    assert.ok(rejected.error.includes("local-llm/qwen3.8-27b"), rejected.error);
    assert.ok(rejected.error.includes("local-llm/qwen4-35b-a3b"), rejected.error);
  });

  test("fails closed when patterns are configured but the session scope is empty", () => {
    const result = validateModel("local-llm/qwen4-35b-a3b", {
      availableModels,
      enabledModels: ["local-llm/*"],
      scopedModels: [],
      levelsFor,
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable: ok asserted false above");
    assert.ok(result.error.includes("local-llm/*"), result.error);
    assert.ok(result.error.includes("session scope is empty"), result.error);
  });
});

describe("buildChildArgs", () => {
  const EXCLUSION = ["--exclude-tools", "subagent,subagent_wait,subagent_kill"];

  test("always excludes the dispatch tools, even for empty options", () => {
    assert.deepEqual(buildChildArgs({}), EXCLUSION);
  });

  test("the exclusion carries exactly the dispatch tool names", () => {
    // The invariant: the denylist is the extension's own registered tool
    // set, so no child can receive a dispatch tool.
    assert.deepEqual(buildChildArgs({})[1], Object.values(DISPATCH_TOOLS).join(","));
    assert.deepEqual(Object.values(DISPATCH_TOOLS), ["subagent", "subagent_wait", "subagent_kill"]);
  });

  test("emits --model and --tools with grep stripped, alongside the exclusion", () => {
    assert.deepEqual(
      buildChildArgs({ model: "local-llm/qwen4:xhigh", tools: "read,grep,ls" }),
      [...EXCLUSION, "--model", "local-llm/qwen4:xhigh", "--tools", "read,ls"],
    );
  });

  test("emits --thinking when given", () => {
    assert.deepEqual(buildChildArgs({ thinking: "high" }), [...EXCLUSION, "--thinking", "high"]);
  });

  test("emits an empty --tools when every requested tool is ungoverned", () => {
    // Interrogate finding 1 (2026-12-08): omitting --tools when stripping
    // empties the allowlist lets the child fall back to pi's default tools
    // (read, bash, edit, write). An all-stripped list is an empty allowlist:
    // the flag must carry the empty value so the child gets zero tools.
    assert.deepEqual(buildChildArgs({ tools: "grep,find" }), [...EXCLUSION, "--tools", ""]);
  });

  test("emits an empty --tools for an explicitly empty allowlist", () => {
    assert.deepEqual(buildChildArgs({ tools: "" }), [...EXCLUSION, "--tools", ""]);
  });

  test("buildChildArgs skips empty-string model and thinking", () => {
    assert.deepEqual(buildChildArgs({ model: "", thinking: "" }), EXCLUSION);
  });
});

describe("toPromptArg", () => {
  // Interrogate finding 2 (2026-12-08): pi's parseArgs never consumes a -p
  // argument starting with "@" as a message; it lands in fileArgs and the
  // whole prompt becomes a file path, so the child runs without the task.
  // The escape is a leading space: the argument leaves the "@" branch and
  // the task text is unchanged. The dynamic import keeps the rest of this
  // file runnable before the export exists (red-first commit).
  test("passes a plain prompt through unchanged", async () => {
    const { toPromptArg } = await import("./lib.ts");
    assert.equal(toPromptArg("do the thing"), "do the thing");
  });

  test("escapes an @-prefixed prompt with a leading space", async () => {
    const { toPromptArg } = await import("./lib.ts");
    assert.equal(
      toPromptArg("@agents/poteto-agent.md read this and follow it"),
      " @agents/poteto-agent.md read this and follow it",
    );
  });
});

describe("pinned discretionary settlements", () => {
  test("ambiguous bare id (2+ models ending /<id>) fails with the unified 'not available' error", () => {
    const result = validateModel("qwen4", {
      availableModels: ["local-llm/qwen4", "other/qwen4"],
      enabledModels: [],
      scopedModels: [],
      levelsFor: () => ["xhigh"],
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable: ok asserted false above");
    assert.ok(result.error.includes("not available"), result.error);
    assert.ok(result.error.includes("qwen4"), result.error);
    // The allowed set is named (enabledModels empty -> availableModels).
    assert.ok(result.error.includes("local-llm/qwen4"), result.error);
    assert.ok(result.error.includes("other/qwen4"), result.error);
  });

  test("levelsFor returning null with a level requested rejects with 'Available levels: none'", () => {
    const result = validateModel("local-llm/qwen4:xhigh", {
      availableModels: ["local-llm/qwen4"],
      enabledModels: [],
      scopedModels: [],
      levelsFor: () => null,
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable: ok asserted false above");
    assert.ok(result.error.includes("does not declare thinking level 'xhigh'"), result.error);
    assert.ok(result.error.includes("none"), result.error);
  });

  test("stripUngovernedTools trims entries and drops empty slots", () => {
    assert.equal(stripUngovernedTools(" read , , ls "), "read,ls");
    assert.equal(stripUngovernedTools("read,,ls"), "read,ls");
  });

  test("parseModelSpec splits on the first ':' and the first '/' only", () => {
    // Level is everything after the FIRST colon.
    assert.deepEqual(parseModelSpec("a/b:c:d"), {
      provider: "a",
      id: "b",
      level: "c:d",
    });
    // Provider is everything before the FIRST slash of the remainder.
    assert.deepEqual(parseModelSpec("a/b/c:x"), {
      provider: "a",
      id: "b/c",
      level: "x",
    });
  });
});

test("checkThinkingLevel: ok when declared, names the set otherwise, empty/null read as none", async () => {
  const { checkThinkingLevel } = await import("./lib.ts");
  assert.deepEqual(checkThinkingLevel("high", ["off", "high"], "m"), { ok: true });
  const bad = checkThinkingLevel("bogus", ["off", "high"], "m");
  assert.equal(bad.ok, false);
  assert.ok(bad.error.includes("does not declare thinking level 'bogus'"), bad.error);
  assert.ok(bad.error.includes("Available levels: off, high"), bad.error);
  assert.ok(checkThinkingLevel("off", null, "m").error.includes("Available levels: none"));
  assert.ok(checkThinkingLevel("off", [], "m").error.includes("Available levels: none"));
});

test("validateModel: an empty supported set rejects with 'Available levels: none'", () => {
  const result = validateModel("m/x:off", {
    availableModels: ["m/x"],
    enabledModels: [],
    scopedModels: [],
    levelsFor: () => [],
  });
  assert.equal(result.ok, false);
  assert.ok(result.error.includes("Available levels: none"), result.error);
});
