// simple-subagent — pure subagent logic.
//
// Zero imports, erasable-syntax-only TypeScript (node --test strips types
// natively; no enums, namespaces, or parameter properties). index.ts and
// subagent-tool.ts import everything exported here.

// The tool names this extension registers for dispatch. The invariant: a
// child never receives any of them — buildChildArgs excludes exactly this
// set from every child, so the hierarchy stays one level deep. The tool
// definitions use these names, so the exclusion list cannot drift from the
// registered tools.
export const DISPATCH_TOOLS = {
  subagent: "subagent",
  wait: "subagent_wait",
  kill: "subagent_kill",
} as const;

// Operator policy: no subagent gets grep/find; bash covers search.
const UNGOVERNED_TOOLS = new Set(["grep", "find"]);

// Drops ungoverned tools (grep, find) from a comma-separated tools csv,
// trimming entries and empty slots. "" maps to "".
export function stripUngovernedTools(toolsCsv: string): string {
  return toolsCsv
    .split(",")
    .map((tool) => tool.trim())
    .filter((tool) => tool !== "" && !UNGOVERNED_TOOLS.has(tool))
    .join(",");
}

// Parses the pi --model grammar: [provider/]id[:level].
export function parseModelSpec(
  spec: string,
): { provider: string | null; id: string; level: string | null } {
  let reference = spec;
  let level: string | null = null;
  const colon = reference.indexOf(":");
  if (colon !== -1) {
    level = reference.slice(colon + 1);
    reference = reference.slice(0, colon);
  }
  let provider: string | null = null;
  const slash = reference.indexOf("/");
  if (slash !== -1) {
    provider = reference.slice(0, slash);
    reference = reference.slice(slash + 1);
  }
  return { provider, id: reference, level };
}

// The thinking-level check, shared by the model spec's :level suffix and the
// standalone `thinking` argument. `levels` is the target model's supported
// set (pi's getSupportedThinkingLevels); null or empty means nothing is
// delegatable.
export function checkThinkingLevel(
  level: string,
  levels: string[] | null,
  modelId: string,
): { ok: true } | { ok: false; error: string } {
  if (levels !== null && levels.includes(level)) return { ok: true };
  const available = levels !== null && levels.length > 0 ? levels.join(", ") : "none";
  return {
    ok: false,
    error: `Model '${modelId}' does not declare thinking level '${level}'. Available levels: ${available}`,
  };
}

// Validates a model spec before spawning a child. Resolution: a
// provider-qualified spec must name an available model exactly; a bare id
// resolves only if exactly one available model ends with /<id>.
// Enablement (interrogate finding 6): pi resolves settings.json
// enabledModels and the --models flag itself, in pi's --models dialect,
// and exposes the resolved set live as ctx.scopedModels. The gate is
// active whenever the session has a resolved scope or patterns are
// configured, and membership is decided by that resolved scope, never by
// re-matching the patterns. Configured patterns with an empty scope fail
// closed: pi resolved nothing delegatable. A requested thinking level
// must be one the target model declares. Errors name the offending spec
// and the allowed set.
export function validateModel(
  spec: string,
  info: {
    availableModels: string[];
    levelsFor: (modelId: string) => string[] | null;
    /** The operator's settings.json enabledModels patterns. */
    enabledModels: string[];
    /** The session's resolved scope (pi's --models/enabledModels resolution
     *  via ctx.scopedModels), as provider/id strings; empty when the
     *  session has no scoping. */
    scopedModels: string[];
  },
): { ok: true; childModel: string } | { ok: false; error: string } {
  const parsed = parseModelSpec(spec);
  const notAvailable = `Model '${spec}' is not available. Allowed models: ${info.availableModels.join(", ")}`;

  let model: string | null = null;
  if (parsed.provider !== null) {
    const full = `${parsed.provider}/${parsed.id}`;
    if (info.availableModels.includes(full)) model = full;
  } else {
    const matches = info.availableModels.filter((candidate) =>
      candidate.endsWith(`/${parsed.id}`),
    );
    if (matches.length === 1) model = matches[0];
  }
  if (model === null) return { ok: false, error: notAvailable };
  const modelId = model;

  if (info.scopedModels.length > 0 || info.enabledModels.length > 0) {
    if (!info.scopedModels.includes(modelId)) {
      return {
        ok: false,
        error:
          info.scopedModels.length > 0
            ? `Model '${modelId}' is available but not enabled. Enabled models: ${info.scopedModels.join(", ")}`
            : `enabledModels is configured (${info.enabledModels.join(", ")}), but the session scope is empty; pi resolved no enabled models. Check the patterns against the agent dir's models.json.`,
      };
    }
  }

  if (parsed.level !== null) {
    const checked = checkThinkingLevel(parsed.level, info.levelsFor(modelId), modelId);
    if (!checked.ok) return checked;
  }

  const childModel = parsed.level !== null ? `${modelId}:${parsed.level}` : modelId;
  return { ok: true, childModel };
}

// Builds the child pi invocation flags. Every child carries --exclude-tools
// for the dispatch tools: pi applies the denylist after all other selection
// options and never registers an excluded tool, so no path — the child's
// default tool set, the defaultTools setting, or an explicit --tools list —
// can hand subagent/subagent_wait/subagent_kill to a child. --tools is
// emitted whenever the caller passes a tools list, even when stripping
// empties it: pi parses an empty --tools list to zero tools, while an
// omitted flag falls back to the child's default set (read, bash, edit,
// write).
export function buildChildArgs(opts: {
  model?: string;
  thinking?: string;
  tools?: string;
}): string[] {
  const args: string[] = [
    "--exclude-tools",
    Object.values(DISPATCH_TOOLS).join(","),
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.thinking) args.push("--thinking", opts.thinking);
  if (opts.tools !== undefined) args.push("--tools", stripUngovernedTools(opts.tools));
  return args;
}

// The prompt as the child's argv message element. pi's parseArgs refuses to
// consume a "-p" argument that starts with "@" as a message: it lands in
// fileArgs and the whole prompt becomes a file path, so the child runs
// without the task (exit 1 "File not found", or the file's contents stand
// in for it). A leading space escapes the "@" branch without changing the
// task text the model sees.
export function toPromptArg(prompt: string): string {
  return prompt.startsWith("@") ? ` ${prompt}` : prompt;
}
