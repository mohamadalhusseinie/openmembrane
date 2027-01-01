export type InputFormat = "auto" | "text" | "openai-chat";
export type OutputFormat = "text" | "json" | "markdown";

export interface ServeCommand {
  readonly command: "serve";
}

export interface McpCommand {
  readonly command: "mcp";
}

export interface DaemonCommand {
  readonly command: "start" | "stop" | "status";
}

export interface IngestCommand {
  readonly command: "ingest";
  readonly file?: string | undefined;
  readonly stdin: boolean;
  readonly tool: string;
  readonly sessionId?: string;
  readonly project?: string | undefined;
  readonly format: InputFormat;
  readonly output?: OutputFormat;
  readonly timeoutMs?: number;
}

export interface ContextCommand {
  readonly command: "context";
  readonly project?: string | undefined;
  readonly query?: string | undefined;
  readonly type?: MemoryType | undefined;
  readonly scope?: MemoryScope | undefined;
  readonly output: OutputFormat;
}

export interface HelpCommand {
  readonly command: "help";
}

export type ManagementOperation = "listMemoryCandidates" | "approveMemoryCandidate" | "rejectMemoryCandidate"
  | "listMemoryConflicts" | "resolveMemoryConflict" | "previewMemoryUpdate"
  | "approveAllCandidates" | "rejectAllCandidates" | "updateMemory" | "supersedeMemory"
  | "reviewStaleMemories" | "exportStaticMemoryFiles" | "getDiagnostics" | "listAuditLog"
  | "configureGitHubTeamMode" | "getCollaborationStatus" | "listCollaborationProposals"
  | "getRepositoryBootstrapStatus" | "planRepositoryBootstrap" | "cancelRepositoryBootstrap" | "decideRepositoryBootstrap"
  | "listRepositoryBootstrapRuns"
  | "updateMemoryCandidate"
  | "approveKnowledgeGateRule" | "revokeKnowledgeGateRule" | "supersedeKnowledgeGateRule"
  | "recordKnowledgeFeedback" | "withdrawKnowledgeFeedback";

export interface ManagementCommand {
  readonly command: "manage";
  readonly operation: ManagementOperation;
  readonly input: EndpointRequest<ManagementOperation>;
  readonly output: OutputFormat;
  readonly timeoutMs?: number;
}

export interface TeamConnectCommand {
  readonly command: "team-connect";
  readonly project?: string;
  readonly repository?: string;
  readonly timeoutMs?: number;
}

export interface GateValidateCommand {
  /** Both read committed gate files without the daemon. */
  readonly command: "gate-validate" | "gate-feedback-summary";
  readonly ref?: string | undefined;
  readonly file?: string | undefined;
  readonly output: OutputFormat;
}

export const githubCheckModes = ["advisory", "required"] as const;
export type GitHubCheckMode = (typeof githubCheckModes)[number];

export interface CheckPrCommand {
  readonly command: "check-pr";
  readonly base?: string | undefined;
  readonly head?: string | undefined;
  readonly diff?: string | undefined;
  readonly snapshot?: string | undefined;
  readonly review?: ModelReviewOptions | undefined;
  /** Publishes the result as a GitHub check run on the head commit. */
  readonly githubCheck?: GitHubCheckMode | undefined;
  readonly output: OutputFormat;
}

export type CliCommand = ServeCommand | McpCommand | DaemonCommand | IngestCommand | ContextCommand | HelpCommand | ManagementCommand
  | TeamConnectCommand | GateValidateCommand | CheckPrCommand;

export interface ParseError {
  readonly ok: false;
  readonly error: string;
  /** Set when the failure is a missing consent/confirmation rather than a usage error. */
  readonly consentRequired?: true;
  readonly output?: OutputFormat;
}

export interface ParseSuccess {
  readonly ok: true;
  readonly value: CliCommand;
}

export type ParseResult = ParseSuccess | ParseError;

function getFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1 || index + 1 >= args.length) return undefined;
  const value = args[index + 1];
  if (value !== undefined && value.startsWith("--")) return undefined;
  return value;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(`--${name}`);
}

export function parseArgs(argv: readonly string[]): ParseResult {
  const result = parseCommand(argv);
  if (result.ok || result.output !== undefined) return result;
  const output = requestedOutput(argv.slice(2));
  return output === undefined ? result : { ...result, output };
}

function requestedOutput(args: readonly string[]): OutputFormat | undefined {
  let value: string | undefined;
  args.forEach((arg, index) => {
    if (arg === "--output") value = args[index + 1];
    else if (arg.startsWith("--output=")) value = arg.slice("--output=".length);
  });
  return value !== undefined && isOutputFormat(value) ? value : undefined;
}

function parseCommand(argv: readonly string[]): ParseResult {
  const args = argv.slice(2);

  if (args.length === 0) {
    return { ok: true, value: { command: "mcp" } };
  }

  const subcommand = args[0];

  if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    return { ok: true, value: { command: "help" } };
  }

  if (subcommand === "serve") {
    return { ok: true, value: { command: "serve" } };
  }

  if (subcommand === "mcp" || subcommand === "start" || subcommand === "stop" || subcommand === "status") {
    return { ok: true, value: { command: subcommand } };
  }

  if (subcommand === "ingest") {
    const file = getFlag(args, "file");
    const stdin = hasFlag(args, "stdin");
    const tool = getFlag(args, "tool") ?? "unknown";
    const sessionId = getFlag(args, "session-id");
    if (hasFlag(args, "session-id") && !sessionId?.trim()) {
      return { ok: false, error: "--session-id requires a non-empty value." };
    }
    const project = getFlag(args, "project");
    const formatRaw = getFlag(args, "format") ?? "auto";
    const output = getFlag(args, "output");
    const timeoutRaw = getFlag(args, "timeout-ms");
    const timeoutMs = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
    if (hasFlag(args, "timeout-ms") && (timeoutMs === undefined || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)) {
      return { ok: false, error: "--timeout-ms requires an integer between 1 and 2147483647." };
    }
    if (output !== undefined && !isOutputFormat(output)) {
      return { ok: false, error: `Invalid output format: "${output}". Must be one of: text, json, markdown` };
    }

    if (!file && !stdin) {
      return { ok: false, error: "ingest requires --file <path> or --stdin" };
    }
    if (file && stdin) {
      return { ok: false, error: "ingest cannot use both --file and --stdin" };
    }

    const validFormats: InputFormat[] = ["auto", "text", "openai-chat"];
    if (!validFormats.includes(formatRaw as InputFormat)) {
      return { ok: false, error: `Invalid format: "${formatRaw}". Must be one of: auto, text, openai-chat` };
    }

    return {
      ok: true,
      value: { command: "ingest", file, stdin, tool, project, format: formatRaw as InputFormat, ...(sessionId === undefined ? {} : { sessionId }), ...(output ? { output } : {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) }
    };
  }

  if (subcommand === "context") {
    const project = getFlag(args, "project");
    const query = getFlag(args, "query");
    const type = getFlag(args, "type");
    const scope = getFlag(args, "scope");
    const outputRaw = getFlag(args, "output") ?? "text";

    if (!isOutputFormat(outputRaw)) {
      return { ok: false, error: `Invalid output format: "${outputRaw}". Must be one of: text, json, markdown` };
    }
    if (type !== undefined && !isMemoryType(type)) return { ok: false, error: "Invalid memory type." };
    if (scope !== undefined && !isMemoryScope(scope)) return { ok: false, error: "Invalid memory scope." };

    return {
      ok: true,
      value: { command: "context", project, query, type, scope, output: outputRaw }
    };
  }

  if (subcommand === "team" && args[1] === "connect") return parseTeamConnect(args.slice(2));
  if (subcommand === "gate" && args[1] === "validate") {
    return parseGateValidate("gate-validate", args.slice(2));
  }
  if (subcommand === "gate" && args[1] === "feedback-summary") return parseGateValidate("gate-feedback-summary", args.slice(2));

  if (subcommand === "check-pr") return parseCheckPr(args.slice(1));

  if (subcommand && ["candidates", "memory", "export", "diagnostics", "audit", "team", "bootstrap", "gate"].includes(subcommand)) {
    return parseManagement(args);
  }
  return { ok: false, error: `Unknown command: "${subcommand}". Use --help for available commands.` };
}

function parseTeamConnect(args: readonly string[]): ParseResult {
  try {
    const { values, positionals } = parseOptions({
      args: [...args],
      options: { project: { type: "string" }, repo: { type: "string" }, "timeout-ms": { type: "string" } },
      allowPositionals: true,
    });
    if (positionals.length > 0) return { ok: false, error: "team connect does not accept positional arguments. Use --repo owner/name." };
    const timeoutRaw = values["timeout-ms"];
    const timeoutMs = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)) {
      return { ok: false, error: "--timeout-ms requires an integer between 1 and 2147483647." };
    }
    return {
      ok: true,
      value: {
        command: "team-connect",
        ...(values.project === undefined ? {} : { project: values.project }),
        ...(values.repo === undefined ? {} : { repository: values.repo }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      },
    };
  } catch (error) {
    if (error instanceof TypeError) return { ok: false, error: error.message };
    throw error;
  }
}

function parseGateValidate(command: GateValidateCommand["command"], args: readonly string[]): ParseResult {
  const name = command.replace("-", " ");
  try {
    const { values, positionals } = parseOptions({
      args: [...args],
      options: { ref: { type: "string" }, output: { type: "string" }, file: { type: "string" } },
      allowPositionals: true,
    });
    if (positionals.length > 0) return { ok: false, error: `${name} does not accept positional arguments.` };
    if (command === "gate-feedback-summary" && values.file !== undefined) return { ok: false, error: `${name} does not accept --file.` };
    if (values.ref !== undefined && values.file !== undefined) return { ok: false, error: "gate validate accepts --ref or --file, not both." };
    if (values.ref !== undefined && (values.ref.trim() === "" || values.ref.startsWith("-"))) {
      return { ok: false, error: "--ref requires a git revision that does not start with \"-\"." };
    }
    if (values.file !== undefined && values.file.trim() === "") return { ok: false, error: "--file requires a non-empty path." };
    const output = values.output ?? "text";
    if (!isOutputFormat(output)) return { ok: false, error: "Invalid output format. Must be one of: text, json, markdown" };
    return { ok: true, value: { command, ref: values.ref, file: values.file, output } };
  } catch (error) {
    if (error instanceof TypeError) return { ok: false, error: error.message };
    throw error;
  }
}

function parseCheckPr(args: readonly string[]): ParseResult {
  try {
    const { values, positionals } = parseOptions({
      args: [...args],
      options: {
        base: { type: "string" }, head: { type: "string" }, diff: { type: "string" }, snapshot: { type: "string" }, output: { type: "string" },
        "review-with": { type: "string" }, "review-model": { type: "string" }, "review-base-url": { type: "string" },
        "review-include-confidential": { type: "boolean" }, "github-check": { type: "string" },
      },
      allowPositionals: true,
    });
    if (positionals.length > 0) return { ok: false, error: "check-pr does not accept positional arguments." };
    for (const flag of ["base", "head"] as const) {
      const value = values[flag];
      if (value !== undefined && (value.trim() === "" || value.startsWith("-"))) {
        return { ok: false, error: `--${flag} requires a git revision that does not start with "-".` };
      }
    }
    for (const flag of ["diff", "snapshot"] as const) {
      if (values[flag]?.trim() === "") return { ok: false, error: `--${flag} requires a non-empty path.` };
    }
    if (values.diff === undefined && values.base === undefined) return { ok: false, error: "check-pr requires --base <git-rev>, or --diff <path>." };
    if (values.diff !== undefined && values.head !== undefined) return { ok: false, error: "check-pr accepts --head or --diff, not both." };
    if (values.diff !== undefined && values.base === undefined && values.snapshot === undefined) {
      return { ok: false, error: "check-pr --diff requires --base <git-rev> or --snapshot <path> to locate the approved snapshot." };
    }
    const provider = reviewProviders.find((candidate) => candidate === values["review-with"]);
    if (values["review-with"] === undefined) {
      const dependent = (["review-model", "review-base-url", "review-include-confidential"] as const).find((flag) => values[flag] !== undefined);
      if (dependent) return { ok: false, error: `--${dependent} requires --review-with, which enables model review.` };
    } else if (!provider) {
      return { ok: false, error: `--review-with must be one of: ${reviewProviders.join(", ")}` };
    }
    const model = values["review-model"]?.trim();
    if (provider && !model) return { ok: false, error: "--review-with requires --review-model <name>." };
    const baseUrl = values["review-base-url"];
    if (baseUrl !== undefined && !isReviewBaseUrl(baseUrl)) {
      return { ok: false, error: "--review-base-url must be an https URL, or an http URL on localhost, without credentials or a query." };
    }
    const review = provider && model
      ? { provider, model, baseUrl, includeConfidentialRules: values["review-include-confidential"] === true }
      : undefined;
    const githubCheck = githubCheckModes.find((mode) => mode === values["github-check"]);
    if (values["github-check"] !== undefined) {
      if (!githubCheck) return { ok: false, error: `--github-check must be one of: ${githubCheckModes.join(", ")}` };
      if (values.diff !== undefined || values.snapshot !== undefined) {
        return { ok: false, error: "--github-check needs the snapshot and the change from git; it does not accept --diff or --snapshot." };
      }
      if (review) return { ok: false, error: "--github-check publishes deterministic results only; it does not accept --review-with." };
    }
    const output = values.output ?? "text";
    if (!isOutputFormat(output)) return { ok: false, error: "Invalid output format. Must be one of: text, json, markdown" };
    return {
      ok: true,
      value: { command: "check-pr", base: values.base, head: values.head, diff: values.diff, snapshot: values.snapshot, review, githubCheck, output },
    };
  } catch (error) {
    if (error instanceof TypeError) return { ok: false, error: error.message };
    throw error;
  }
}

function isOutputFormat(value: string): value is OutputFormat {
  return value === "text" || value === "json" || value === "markdown";
}

function isMemoryType(value: string): value is MemoryType {
  return memoryTypes.some((type) => type === value);
}

function isMemoryScope(value: string): value is MemoryScope {
  return memoryScopes.some((scope) => scope === value);
}

function parseManagement(args: readonly string[]): ParseResult {
  const grouped = args[0] === "candidates" || args[0] === "memory" || args[0] === "team" || args[0] === "bootstrap" || args[0] === "gate";
  const key = grouped ? `${args[0]} ${args[1] ?? ""}` : args[0] ?? "";
  const operations: Record<string, { name: ManagementOperation; flags?: string[]; id?: "candidateId" | "memoryId" | "ruleId" | "feedbackId" }> = {
    "candidates list": { name: "listMemoryCandidates", flags: ["limit", "run-id"] },
    "candidates update": { name: "updateMemoryCandidate", id: "candidateId", flags: ["run-id", "expected-updated-at", "content", "type", "scope", "reason", "tags"] },
    "candidates approve": { name: "approveMemoryCandidate", id: "candidateId" },
    "candidates reject": { name: "rejectMemoryCandidate", id: "candidateId", flags: ["reason"] },
    "candidates conflicts": { name: "listMemoryConflicts", flags: ["limit", "run-id"] },
    "candidates resolve": { name: "resolveMemoryConflict", id: "candidateId", flags: ["resolution", "conflict-token", "content", "reason"] },
    "candidates approve-all": { name: "approveAllCandidates", flags: ["run-id"] },
    "candidates reject-all": { name: "rejectAllCandidates", flags: ["reason", "run-id"] },
    "memory update": { name: "updateMemory", id: "memoryId", flags: ["content", "type", "scope", "tags", "preview", "resolution", "conflict-token"] },
    "memory supersede": { name: "supersedeMemory", id: "memoryId", flags: ["reason", "replacement-id"] },
    "memory stale": { name: "reviewStaleMemories", flags: ["stale-after-months"] },
    export: { name: "exportStaticMemoryFiles", flags: ["targets", "output-dir", "include-confidential", "preview"] },
    diagnostics: { name: "getDiagnostics", flags: ["severity", "code", "limit"] },
    audit: { name: "listAuditLog", flags: ["limit"] },
    "team configure": { name: "configureGitHubTeamMode", flags: ["host", "owner", "repo"] },
    "team status": { name: "getCollaborationStatus" },
    "team proposals": { name: "listCollaborationProposals", flags: ["limit"] },
    "bootstrap status": { name: "getRepositoryBootstrapStatus", flags: ["source"] },
    "bootstrap plan": { name: "planRepositoryBootstrap", flags: ["files", "budget", "source", "confirm-expanded-budget"] },
    "bootstrap runs": { name: "listRepositoryBootstrapRuns", flags: ["limit", "run-id"] },
    "bootstrap cancel": { name: "cancelRepositoryBootstrap", flags: ["run-id"] },
    "bootstrap accept": { name: "decideRepositoryBootstrap", flags: ["consent-token", "selection-token", "files", "budget", "source", "confirm-expanded-budget", "lookup-pull-requests"] },
    "bootstrap decline": { name: "decideRepositoryBootstrap" },
    "bootstrap retry": { name: "decideRepositoryBootstrap", flags: ["consent-token", "selection-token", "files", "budget", "source", "confirm-expanded-budget", "lookup-pull-requests"] },
    "gate approve": { name: "approveKnowledgeGateRule", id: "memoryId", flags: ["paths", "enforceable", "forbidden-regex", "regex-flags", "companion-paths", "forbidden-imports", "preview"] },
    "gate revoke": { name: "revokeKnowledgeGateRule", id: "ruleId", flags: ["reason", "preview"] },
    "gate supersede": { name: "supersedeKnowledgeGateRule", id: "ruleId", flags: ["replacement-id", "reason", "preview"] },
    "gate feedback": { name: "recordKnowledgeFeedback", id: "ruleId", flags: ["kind", "rule-revision", "finding", "head", "paths", "expires-on", "reason", "preview"] },
    "gate withdraw-feedback": { name: "withdrawKnowledgeFeedback", id: "feedbackId", flags: ["reason", "preview"] },
  };
  const operation = operations[key];
  if (!operation) return { ok: false, error: `Unknown command: "${key}". Use --help for available commands.` };
  const booleanFlags = ["preview", "include-confidential", "enforceable", "lookup-pull-requests", "confirm-expanded-budget"];
  const options: Record<string, { type: "string" | "boolean" }> = {};
  for (const flag of ["project", "output", "timeout-ms", ...(operation.flags ?? [])]) {
    options[flag] = { type: booleanFlags.includes(flag) ? "boolean" : "string" };
  }
  try {
    const { values, positionals } = parseOptions({ args: args.slice(grouped ? 2 : 1), options, allowPositionals: true });
    const output = values.output ?? "text";
    if (typeof output !== "string" || !isOutputFormat(output)) return { ok: false, error: "Invalid output format. Must be one of: text, json, markdown" };
    const timeoutRaw = values["timeout-ms"];
    const timeoutMs = typeof timeoutRaw === "string" ? Number(timeoutRaw) : undefined;
    if (timeoutRaw !== undefined && (timeoutMs === undefined || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)) {
      return { ok: false, error: "--timeout-ms requires an integer between 1 and 2147483647." };
    }
    if (positionals.length !== (operation.id ? 1 : 0)) return { ok: false, error: operation.id ? `${key} requires exactly one ID.` : `${key} does not accept positional arguments.` };
    let input: Record<string, unknown> = { projectRoot: process.cwd() };
    if (values.project !== undefined) input.projectId = values.project;
    if (operation.id) input[operation.id] = positionals[0];
    const fields: Record<string, string> = {
      "replacement-id": operation.name === "supersedeKnowledgeGateRule" ? "replacementRuleId" : "replacementId",
      "stale-after-months": "staleAfterMonths",
      "output-dir": "outputDir", "include-confidential": "includeConfidential",
      "consent-token": "consentToken", "lookup-pull-requests": "lookupPullRequests",
      "selection-token": "selectionToken",       files: "selectedPaths", budget: "budget", source: "source",
      "confirm-expanded-budget": "confirmExpandedBudget",
      "run-id": "runId",
      "conflict-token": "conflictToken",
      "expected-updated-at": "expectedUpdatedAt",
      "rule-revision": "ruleRevision", finding: "findingId", head: "headRevision", "expires-on": "expiresOn",
    };
    for (const flag of operation.flags ?? []) {
      const value = values[flag];
      if (value === undefined || ["host", "owner", "repo", "enforceable", "forbidden-regex", "regex-flags", "companion-paths", "forbidden-imports"].includes(flag)) continue;
      input[fields[flag] ?? flag] = flag === "limit" || flag === "stale-after-months" || flag === "rule-revision"
        ? Number(value) : (flag === "tags" || flag === "targets" || flag === "files" || flag === "paths") && typeof value === "string"
          ? splitList(value) : value;
    }
    if (operation.name === "approveKnowledgeGateRule") {
      const pattern = values["forbidden-regex"];
      const flags = values["regex-flags"];
      if (flags !== undefined && pattern === undefined) return { ok: false, error: "--regex-flags requires --forbidden-regex." };
      if ([pattern, values["companion-paths"], values["forbidden-imports"]].filter((value) => value !== undefined).length > 1) {
        return { ok: false, error: "Use only one of --forbidden-regex, --companion-paths, or --forbidden-imports." };
      }
      if (values.enforceable === true) input.level = "enforceable";
      if (pattern !== undefined) input.assertion = { kind: "forbidden_regex", pattern, ...(flags !== undefined ? { flags } : {}) };
      if (typeof values["companion-paths"] === "string") input.assertion = { kind: "companion_change", companionPaths: splitList(values["companion-paths"]) };
      if (typeof values["forbidden-imports"] === "string") input.assertion = { kind: "forbidden_import", modules: splitList(values["forbidden-imports"]) };
    }
    if (operation.name === "configureGitHubTeamMode") {
      input.repository = { host: values.host ?? "github.com", owner: values.owner, name: values.repo };
    }
    if (operation.name === "decideRepositoryBootstrap") input.decision = args[1];
    const consentError = missingBootstrapConsent(key, values);
    if (consentError) return { ok: false, error: consentError, consentRequired: true, output };
    if (operation.name === "updateMemory" && !["content", "type", "scope", "tags"].some((field) => field in input)) {
      return { ok: false, error: "memory update requires --content, --type, --scope, or --tags." };
    }
    let { name } = operation;
    if (name === "updateMemory") {
      const { preview, resolution, conflictToken, ...update } = input;
      if (resolution !== undefined || conflictToken !== undefined) {
        if (preview === true) return { ok: false, error: "memory update --preview does not accept --resolution or --conflict-token." };
        update.conflictResolution = { resolution, conflictToken };
      }
      if (preview === true) name = "previewMemoryUpdate";
      input = update;
    }
    const parsed = endpoints[name].request.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: `Invalid ${key} options: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`, output };
    }
    return { ok: true, value: { command: "manage", operation: name, input: parsed.data, output, ...(timeoutMs === undefined ? {} : { timeoutMs }) } };
  } catch (error) {
    if (error instanceof TypeError) return { ok: false, error: error.message };
    throw error;
  }
}

function splitList(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function missingBootstrapConsent(key: string, values: Record<string, unknown>): string | undefined {
  if (key !== "bootstrap plan" && key !== "bootstrap accept" && key !== "bootstrap retry") return undefined;
  if (values.budget === "expanded" && values["confirm-expanded-budget"] !== true) {
    return `${key} --budget expanded requires --confirm-expanded-budget. Review the expanded limits first; nothing was planned or sent.`;
  }
  if (key === "bootstrap plan") return undefined;
  if (values["consent-token"] === undefined) {
    return `${key} requires --consent-token. Review "extractionDestination" from "openmembrane bootstrap status --output json" and pass its "consentToken"; nothing was scanned or sent.`;
  }
  if (values["selection-token"] === undefined || values.files === undefined) {
    return `${key} requires --files and --selection-token. Preview the scope with "openmembrane bootstrap plan --files <paths> --output json" and pass its "selectionToken" with the same files; nothing was scanned or sent.`;
  }
  return undefined;
}

export const USAGE = `Usage: openmembrane <command> [options]

Commands:
  mcp                       Start MCP stdio server (default when no command is given)
  serve                     Run the local daemon in the foreground
  start                     Start the local daemon detached
  stop                      Gracefully stop the local daemon
  status                    Check whether the local daemon is running
  ingest                    Submit a session transcript for memory extraction
  context                   Retrieve relevant memories for a project
  candidates list | update <id> | approve <id> | reject <id> | approve-all | reject-all
             conflicts | resolve <id>
                            Show proposals that contradict saved memories and decide them
  memory update <id> | supersede <id> | stale
  export                    Export static memory files (or --preview without writes)
  diagnostics               List local diagnostic events
  audit                     List recent audit events
  team connect              Guided GitHub.com Team connection (interactive)
  team configure | status | proposals
                            Configure or inspect GitHub Team mode and its proposal history
  bootstrap status | plan | accept | decline | retry | cancel | runs
                            Inspect, plan selected files and consent to a repository scan
                            plan requires --files (comma-separated project-relative paths)
                            --source working_tree|snapshot reads current files (default) or HEAD
                            accept/retry require tokens from status and plan
                            cancel requires --run-id from status
                            runs lists bounded run history (--limit 1-50, --run-id)
                            --lookup-pull-requests opts in to GitHub metadata queries
  gate approve <memoryId> | revoke <ruleId> | supersede <ruleId>
                            Explicitly manage openmembrane/knowledge-gate.json
  gate feedback <ruleId> | withdraw-feedback <feedbackId>
                            Record a judgement or a limited exception in
                            openmembrane/knowledge-feedback.json
  gate feedback-summary     Count recorded feedback and list open proposals locally (no daemon)
  gate validate             Validate the knowledge-gate snapshot locally (no daemon)
  check-pr                  Check a change against the approved snapshot locally (no daemon)

Ingest options:
  --file <path>             Path to session transcript file
  --stdin                   Read transcript from stdin
  --tool <name>             Source tool name (default: "unknown")
  --session-id <id>         Stable source session ID for replay and rejection tracking
  --project <id>            Project identifier (default: env/cwd basename)
  --format <type>           Input format: auto, text, openai-chat (default: auto)
  --output <format>         text, json, markdown (default: json for ingest)
  --timeout-ms <ms>         Ingestion deadline (default: 1800000, or 30 minutes)

Context options:
  --project <id>            Project identifier (default: env/cwd basename)
  --query <string>          Relevance query for ranking
  --type <type>             Filter by memory type
  --scope <scope>           Filter by scope
  --output <format>         Output format: text, json, markdown (default: text)

Management options:
  --timeout-ms <ms>         Request deadline (default: 1800000, or 30 minutes)
  --project <id>            Override the project ID
  --output <format>         text, json, markdown (default: text)
  --limit <number>          candidates list, candidates conflicts, diagnostics, audit
  --reason <text>           Reject candidates or supersede a memory
  --resolution <choice>     candidates resolve: keep_existing, replace_existing, merge, keep_both
                            memory update: replace_existing, keep_both
  --conflict-token <token>  The "conflictToken" from candidates conflicts or memory update --preview
  --content <text>          memory update: replacement content; candidates resolve: merged content
  --type <type>             memory update: memory type
  --scope <scope>           memory update: memory scope
  --tags <a,b>              memory update: comma-separated tags
  --replacement-id <id>     memory supersede: replacement memory
  --stale-after-months <n>  memory stale: age threshold (default: 6)
  --targets <a,b>           export: agents,claude,copilot,cursor,project_memory
  --output-dir <path>       export: directory relative to the caller's project
  --include-confidential    export: explicitly include confidential memories
  --preview                 export: render files without writing them; memory update: show conflicts only
  --severity <severity>     diagnostics: debug,info,warning,error
  --code <code>             diagnostics: filter by code
  --host <host>             team configure: GitHub host (default: github.com)
  --owner <owner>           team configure: private repository owner (required)
  --repo <name>             team configure: private repository name (required)

Team connect options:
  --repo <owner/name|url>   Preselect a GitHub.com repository instead of picking one
  --project <id>            Override the project ID
  --timeout-ms <ms>         Request deadline (default: 1800000, or 30 minutes)

Knowledge gate options:
  --paths <a,b>             gate approve: repo-relative path globs the rule applies to
  --enforceable             gate approve: approve as enforceable (requires one assertion option)
  --forbidden-regex <re>    gate approve: verifiable assertion; matching changes fail
  --regex-flags <flags>     gate approve: regex flags from "imsu"
  --companion-paths <a,b>   gate approve: verifiable assertion; changes under --paths must also
                            change one of these paths
  --forbidden-imports <a,b> gate approve: verifiable assertion; JS/TS files under --paths must not
                            add imports of these modules
  --reason <text>           gate revoke (required) or gate supersede
  --replacement-id <id>     gate supersede: replacement rule ID (required)
  --kind <kind>             gate feedback: confirmed_violation, false_positive, exception,
                            knowledge_correction
  --rule-revision <n>       gate feedback: rule revision the judgement is about (required)
  --finding <id>            gate feedback: finding ID from a check-pr report; required for
                            confirmed_violation and false_positive
  --head <commit>           gate feedback: full head revision of that report; required with
                            those kinds
  --paths <a,b>             gate feedback --kind exception: files whose findings are waived
  --expires-on <date>       gate feedback --kind exception: last day, YYYY-MM-DD (at most 180 days)
  --reason <text>           gate feedback | withdraw-feedback (required)
  --preview                 gate approve | revoke | supersede | feedback | withdraw-feedback:
                            show the result without writing
  --ref <git-rev>           gate validate | feedback-summary: read a git revision (e.g. PR base)
  --file <path>             gate validate: read a snapshot file instead of the working tree

Check-pr options:
  --base <git-rev>          Target branch or commit; the approved snapshot is read from it
  --head <git-rev>          Change to check, compared from its merge base (default: HEAD)
  --diff <path>             Check a saved "git diff" file instead of --head
  --snapshot <path>         Read the approved snapshot from a file instead of --base
  --output <format>         text, json, markdown (default: text)
  --review-with <provider>  Opt in to model review (openai, anthropic): sends the text of applicable
                            advisory rules without an assertion, and redacted diffs of the files they
                            apply to, to the provider. Suggestions never fail the check.
  --review-model <name>     Model for --review-with (required with it)
  --review-base-url <url>   Send the review to another endpoint, for example a local model
  --review-include-confidential
                            Also send rules classified as confidential
  --github-check <mode>     Publish the result as a check on the head commit (GitHub.com only, for
                            GitHub Actions). advisory: never fails. required: fails on a violation
                            of an enforceable rule or if the change could not be evaluated. The exit
                            code follows; advisory exits 0 once the check is published.

Start the daemon with "openmembrane start" before using client commands
(gate validate, gate feedback-summary, and check-pr do not need it).
Commands never prompt; consent and expanded budgets require explicit flags.

Exit codes:
  0  Success
  1  Unexpected failure (including request timeouts; check status before retrying)
  2  Invalid usage, invalid request, or request refused by policy
  3  Consent or confirmation required (missing/stale token, unconfirmed expanded budget)
  4  Prerequisite unavailable (daemon not running, no Git snapshot, no extractor)
  5  Partial completion (scan hit a limit or skipped files, or approve-all skipped candidates),
     or check-pr could not evaluate the change
  6  Repository scan cancelled
  7  check-pr found a violation of an enforceable rule (advisory findings exit 0)
With --output json, errors are written to stderr as {"error":{code,message,diagnosticId,exitCode}}.

Environment:
  OPENMEMBRANE_HOME         Storage directory (default: .openmembrane)
  OPENMEMBRANE_PROJECT_ID   Default project ID (default: cwd basename)
  OPENMEMBRANE_STORAGE_BACKEND  Storage backend: json, sqlite (default: json)
  OPENMEMBRANE_REVIEW_API_KEY   API key for check-pr --review-with
  GITHUB_TOKEN, GITHUB_REPOSITORY  Access and owner/name for check-pr --github-check
`;
import { parseArgs as parseOptions } from "node:util";
import { memoryScopes, memoryTypes } from "@openmembrane/core";
import type { MemoryScope, MemoryType } from "@openmembrane/core";
import { endpoints } from "@openmembrane/protocol";
import type { EndpointRequest } from "@openmembrane/protocol";
import { isReviewBaseUrl, reviewProviders } from "./modelReview";
import type { ModelReviewOptions } from "./modelReview";
