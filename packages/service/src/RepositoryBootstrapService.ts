import { createHash } from "node:crypto";
import { OpenMembraneError, SecretDetector } from "@openmembrane/core";
import type {
  ExtractionConfig, ExtractionDiagnostics, MemoryCandidate, MemoryExtractor, RepositoryBootstrapDecision,
  RepositoryBootstrapPlan,
  RepositoryBootstrapRecord, RepositoryBootstrapStatus,
} from "@openmembrane/core";
import { RepositoryBootstrapStore } from "@openmembrane/storage";
import { createId, nowIso } from "@openmembrane/shared";
import type { ProjectState } from "./factory";
import { RepositoryScanner, repositoryScanLimits } from "./RepositoryScanner";
import type { CommandRunner } from "./collaboration/GitHubCli";

type SerializePersistence = <T>(operation: () => Promise<T>) => Promise<T>;
const bootstrapLimits = {
  standard: { candidates: 400, durationMs: 5 * 60_000 },
  expanded: { candidates: 800, durationMs: 10 * 60_000 },
} as const;
const maxRetries = 3;
const prerequisiteMessages = {
  git_repository: "This project folder is not inside a Git repository, so no files were discovered or scanned. Repository scans rely on Git to apply ignore rules: run `git init` in the project root, commit the files you want analysed, and refresh. OpenMembrane never scans every file in a non-Git folder.",
  initial_commit: "This Git repository has no commits yet, so no files were scanned. Commit the files you want analysed and refresh.",
} as const;

export class RepositoryBootstrapService {
  private readonly store: RepositoryBootstrapStore;
  private readonly scanner: RepositoryScanner;
  private active = false;
  private activeRun: { runId: string; controller: AbortController; timedOut: boolean } | undefined;

  constructor(
    private readonly project: Pick<ProjectState, "storageDir" | "storageBackend" | "projectRoot" | "defaultProjectId" | "pipeline" | "diagnosticsLogStore" | "relationshipService">,
    private readonly config: ExtractionConfig,
    private readonly extractor: (onDiagnostics: (diagnostics: ExtractionDiagnostics) => void) => MemoryExtractor,
    runner: CommandRunner,
  ) {
    this.store = new RepositoryBootstrapStore(project.storageDir, project.defaultProjectId, project.projectRoot, project.storageBackend);
    this.scanner = new RepositoryScanner(project.projectRoot, runner);
  }

  async status(source: "snapshot" | "working_tree" = "working_tree"): Promise<RepositoryBootstrapStatus> {
    return (await this.evaluate(source)).status;
  }

  // Retrieval only needs to know whether consent is pending, so skip the file preview.
  async invitation(): Promise<RepositoryBootstrapStatus | undefined> {
    const record = await this.store.read();
    if (record && record.state !== "consent_required") return undefined;
    const { status } = await this.evaluate("working_tree", false);
    return status.state === "consent_required" && status.snapshotCommit ? status : undefined;
  }

  // Reported status keeps a finished run's snapshot; admission must use the current one.
  private async evaluate(
    source: "snapshot" | "working_tree",
    includePreview = true,
  ): Promise<{ status: RepositoryBootstrapStatus; currentSnapshot: string | undefined }> {
    const snapshot = await this.scanner.snapshot();
    const preview = snapshot && includePreview
      ? await this.scanner.previewFiles(snapshot, 128 * 1024, source) : { files: [], omitted: 0 };
    const prerequisite = snapshot ? undefined : await this.scanner.prerequisite();
    let record = await this.store.read();
    if (record?.state === "running" && !this.active) {
      record = { ...record, state: "failed", updatedAt: nowIso() };
      await this.store.save(record);
      await this.diagnostic("warning", "REPOSITORY_SCAN_INTERRUPTED", "A repository scan was interrupted. Review its partial proposals and retry explicitly.");
    }
    const state = record?.state ?? "consent_required";
    const enabled = this.config.enabled && this.config.provider !== "mock";
    const destination = this.destination();
    const token = createHash("sha256").update(JSON.stringify([
      process.platform === "win32" ? this.project.projectRoot.toLowerCase() : this.project.projectRoot,
      process.platform === "win32" ? this.project.storageDir.toLowerCase() : this.project.storageDir,
      this.project.defaultProjectId, this.project.storageBackend, snapshot, source,
      this.config.provider, this.config.baseUrl, this.config.model, enabled,
    ])).digest("hex");
    const messages = {
      consent_required: source === "working_tree"
        ? "Scan selected working-tree code and documentation to propose existing facts? Nothing becomes active until approved."
        : "Scan selected committed code and documentation to propose existing facts? Nothing becomes active until approved.",
      declined: "Repository scanning was declined. Session memory continues normally.",
      running: "Extracting repository facts for review.",
      completed: "Repository scan completed within its file and byte limits. Review the proposed facts before they become active.",
      failed: "Repository scan failed or was interrupted. Partial proposals remain pending; retry explicitly.",
      cancelled: "Repository scan was cancelled. Partial proposals remain pending for review.",
    };
    const limits = bootstrapLimits[record?.budget ?? "standard"];
    const reportedSnapshot = ["completed", "running", "failed", "cancelled"].includes(state) ? record?.snapshotCommit : snapshot;
    return { currentSnapshot: snapshot, status: {
      state, ...(record?.runId ? { runId: record.runId } : {}), source, consentToken: token,
      ...(reportedSnapshot ? { snapshotCommit: reportedSnapshot } : {}),
      extractionDestination: destination, canScan: snapshot !== undefined && enabled,
      ...(prerequisite ? { prerequisite } : {}),
      message: record?.timeLimitExceeded ? "Repository scan reached its time limit. Partial proposals remain pending; retry explicitly."
        : record?.outputLimitReached ? "Repository scan reached its candidate limit. Partial proposals remain pending; review them or retry explicitly."
        : state === "completed" || state === "declined" || state === "failed" ? messages[state]
        : prerequisite ? prerequisiteMessages[prerequisite]
        : !enabled ? "Configure a local or explicitly authorized LLM extractor in the daemon, then return to approve the repository scan."
          : messages[state],
      scannedFiles: record?.scannedFiles ?? 0, skippedFiles: record?.skippedFiles ?? 0,
      pendingCount: record?.pendingCount ?? 0, rejectedCount: record?.rejectedCount ?? 0,
      availableFiles: preview.files, omittedFiles: preview.omitted,
      processedFileCount: record?.processedFiles.length ?? 0,
      plannedFileCount: record?.selectedPaths?.length ?? 0,
      extractedCandidateCount: record?.extractedCandidateCount ?? 0,
      maxCandidates: limits.candidates,
      maxDurationSeconds: limits.durationMs / 1000,
      retryCount: record?.retryCount ?? 0,
      maxRetries,
      outputLimitReached: record?.outputLimitReached ?? false,
      timeLimitExceeded: record?.timeLimitExceeded ?? false,
    } };
  }

  async plan(input: {
    selectedPaths: string[];
    budget?: "standard" | "expanded";
    confirmExpandedBudget?: boolean;
    source?: "snapshot" | "working_tree";
  }): Promise<RepositoryBootstrapPlan> {
    const snapshotCommit = await this.scanner.snapshot();
    if (!snapshotCommit) throw invalid(prerequisiteMessages[await this.scanner.prerequisite()]);
    const budget = input.budget ?? "standard";
    const source = input.source ?? "working_tree";
    if (budget === "expanded" && input.confirmExpandedBudget !== true) {
      throw invalid("Confirm the expanded scan budget explicitly before planning this selection.");
    }
    const caps = budget === "expanded"
      ? { files: 200, fileBytes: 128 * 1024, totalBytes: 4 * 1024 * 1024 }
      : repositoryScanLimits;
    if (!Array.isArray(input.selectedPaths) || input.selectedPaths.length === 0 ||
      input.selectedPaths.length > caps.files || new Set(input.selectedPaths).size !== input.selectedPaths.length) {
      throw invalid(`Select between 1 and ${caps.files} distinct eligible files.`);
    }
    const preview = await this.scanner.previewFiles(snapshotCommit, caps.fileBytes, source);
    const byPath = new Map(preview.files.map(file => [file.path, file]));
    const files = input.selectedPaths.map(path => byPath.get(path));
    if (files.some(file => file === undefined)) {
      throw invalid("The selected files changed or are no longer eligible. Refresh the scope preview before scanning.");
    }
    const selected = files as NonNullable<(typeof files)[number]>[];
    const inputBytes = selected.reduce((total, file) => total + file.size, 0);
    if (inputBytes > caps.totalBytes) throw invalid(`The selection exceeds the ${caps.totalBytes}-byte input limit.`);
    const selectionToken = createHash("sha256").update(JSON.stringify([
      this.project.projectRoot, this.project.storageDir, this.project.defaultProjectId, this.project.storageBackend,
      snapshotCommit, this.config.provider, this.config.baseUrl, this.config.model, budget, source,
      selected.map(({ path, size, contentHash }) => [path, size, contentHash]).sort(([a], [b]) => String(a).localeCompare(String(b))),
    ])).digest("hex");
    return {
      selectionToken, snapshotCommit, files: selected, omittedFiles: preview.omitted,
      inputBytes, estimatedTokens: Math.ceil(inputBytes / 4), budget, source,
    };
  }

  async decide(
    input: RepositoryBootstrapDecision,
    serialize: SerializePersistence = (operation) => operation(),
  ): Promise<RepositoryBootstrapStatus> {
    const { status, currentSnapshot } = await this.evaluate(input.source ?? "working_tree");
    let plan: RepositoryBootstrapPlan | undefined;
    if (input.decision !== "decline") {
      if (!input.selectionToken || !input.selectedPaths) {
        throw invalid("Preview and confirm a selected file scope before scanning the repository.");
      }
      plan = await this.plan({
        selectedPaths: input.selectedPaths,
        ...(input.budget === undefined ? {} : { budget: input.budget }),
        ...(input.confirmExpandedBudget === undefined ? {} : { confirmExpandedBudget: input.confirmExpandedBudget }),
        ...(input.source === undefined ? {} : { source: input.source }),
      });
      if (plan.snapshotCommit !== currentSnapshot || plan.selectionToken !== input.selectionToken) {
        throw invalid("Selected file contents or scope changed. Review the refreshed preview and confirm again.");
      }
    }
    const admitted = await serialize(() => this.admit(input, status, plan));
    if ("status" in admitted) return admitted.status;
    const record = admitted.record;
    const controller = new AbortController();
    const run = { runId: record.runId!, controller, timedOut: false };
    this.activeRun = run;
    const timeout = setTimeout(() => {
      run.timedOut = true;
      controller.abort();
    }, bootstrapLimits[record.budget ?? "standard"].durationMs);
    try {
      await this.scan(record, serialize, controller.signal);
      await serialize(async () => {
        record.state = controller.signal.aborted ? (run.timedOut ? "failed" : "cancelled")
          : record.outputLimitReached ? "failed" : "completed";
        if (run.timedOut) record.timeLimitExceeded = true;
        record.updatedAt = nowIso();
        await this.store.save(record);
      });
      if (run.timedOut) {
        await this.diagnostic("warning", "REPOSITORY_SCAN_TIME_LIMIT", "Repository extraction reached its time limit. Partial proposals remain pending for review.");
      }
    } catch (error) {
      if (controller.signal.aborted) {
        await serialize(async () => {
          record.state = run.timedOut ? "failed" : "cancelled";
          if (run.timedOut) record.timeLimitExceeded = true;
          record.updatedAt = nowIso();
          await this.store.save(record);
        });
        if (run.timedOut) {
          await this.diagnostic("warning", "REPOSITORY_SCAN_TIME_LIMIT", "Repository extraction reached its time limit. Partial proposals remain pending for review.");
        }
        return this.status(input.source);
      }
      await serialize(async () => {
        record.state = "failed";
        record.updatedAt = nowIso();
        await this.store.save(record);
        await this.diagnostic("error", "REPOSITORY_SCAN_FAILED", "Repository extraction failed. Partial proposals remain pending; check the extractor and retry.");
      });
      throw error;
    } finally {
      clearTimeout(timeout);
      this.active = false;
      this.activeRun = undefined;
    }
    return this.status(input.source);
  }

  async cancel(runId: string, serialize: SerializePersistence = operation => operation()): Promise<RepositoryBootstrapStatus> {
    await serialize(async () => {
      if (!this.activeRun || this.activeRun.runId !== runId) {
        throw invalid("The requested repository scan is not currently running.");
      }
      this.activeRun.controller.abort();
      const record = await this.store.read();
      if (record?.runId === runId && record.state === "running") {
        record.state = "cancelled";
        record.updatedAt = nowIso();
        await this.store.save(record);
      }
    });
    return this.status();
  }

  private async admit(
    input: RepositoryBootstrapDecision,
    status: RepositoryBootstrapStatus,
    plan?: RepositoryBootstrapPlan,
  ): Promise<{ status: RepositoryBootstrapStatus } | { record: RepositoryBootstrapRecord }> {
    if (this.active) throw invalid("A repository scan is already running.");
    if (input.decision === "decline") {
      if (status.state === "completed") return { status };
      const previous = await this.store.read();
      await this.store.save({
        ...(previous ?? this.emptyRecord()), state: "declined", updatedAt: nowIso(),
      });
      return { status: await this.status() };
    }
    if (input.consentToken !== status.consentToken) {
      throw invalid("The repository snapshot or extraction destination changed. Read the scan status and confirm consent again.");
    }
    if (!status.canScan || !plan) throw invalid(status.message);
    if (status.state === "completed" && input.decision !== "retry") return { status };
    if (status.state !== "consent_required" && input.decision !== "retry") {
      throw invalid("Use an explicit retry to start a new repository scan after the initial decision.");
    }
    const previous = await this.store.read();
    const sameFailedScope = previous?.selectionToken === input.selectionToken && previous?.state !== "completed";
    const retryCount = input.decision === "retry" && sameFailedScope
      ? (previous?.retryCount ?? 0) + 1 : 0;
    if (retryCount > maxRetries) throw invalid(`Repository scans are limited to ${maxRetries} explicit retries.`);
    const record: RepositoryBootstrapRecord = {
      ...this.emptyRecord(),
      state: "running", consentToken: status.consentToken, snapshotCommit: plan.snapshotCommit,
      runId: createId("run"),
      selectionToken: plan.selectionToken, selectedPaths: input.selectedPaths!,
      contentHashes: Object.fromEntries(plan.files.map(file => [file.path, file.contentHash])),
      budget: plan.budget, source: plan.source,
      lookupPullRequests: input.lookupPullRequests === true, retryCount,
      updatedAt: nowIso(),
    };
    await this.store.save(record);
    this.active = true;
    return { record };
  }

  private async scan(record: RepositoryBootstrapRecord, serialize: SerializePersistence, signal: AbortSignal): Promise<void> {
    const snapshot = record.snapshotCommit!;
    const workingTree = record.source === "working_tree";
    const paths = record.selectedPaths!;
    const providerDiagnostics: ExtractionDiagnostics[] = [];
    const extractor = this.extractor((diagnostics) => { providerDiagnostics.push(diagnostics); });
    const secretDetector = new SecretDetector();
    const candidateLimit = bootstrapLimits[record.budget ?? "standard"].candidates;
    const prCache = new Map<string, Awaited<ReturnType<RepositoryScanner["pullRequests"]>>>();
    for (const path of paths) {
      if (signal.aborted) return;
      if (record.processedFiles.includes(path)) continue;
      if ((record.extractedCandidateCount ?? 0) >= candidateLimit) {
        record.outputLimitReached = true;
        await serialize(() => this.store.save(record));
        return;
      }
      const workingFile = workingTree
        ? await this.scanner.readWorkingFile(path, record.budget === "expanded" ? 128 * 1024 : repositoryScanLimits.fileBytes)
        : undefined;
      const raw = workingTree ? workingFile?.content : await this.scanner.read(snapshot, path);
      if (raw === undefined || (workingFile && workingFile.contentHash !== record.contentHashes?.[path])) {
        if (workingTree) throw invalid("A selected file changed after preview. No updated source was submitted; refresh the scope and confirm again.");
        await serialize(async () => {
          record.skippedFiles++;
          record.processedFiles.push(path);
          await this.store.save(record);
        });
        continue;
      }
      // git status can miss tracked edits (e.g. assume-unchanged), so attribute only content matching the snapshot blob.
      const committed = workingFile?.tracked && !workingFile.modified
        ? await this.scanner.read(snapshot, path).catch(() => undefined)
        : undefined;
      const matchesSnapshot = committed !== undefined && committed.replace(/\r\n/g, "\n") === raw.replace(/\r\n/g, "\n");
      let text = raw.replace(/\r\n/g, "\n");
      const spans: Array<{ start: number; end: number }> = [];
      for (const finding of secretDetector.scan(text)) {
        const previous = spans[spans.length - 1];
        if (previous && finding.start <= previous.end) previous.end = Math.max(previous.end, finding.end);
        else spans.push({ start: finding.start, end: finding.end });
      }
      // Merged original spans keep coordinates stable for overlapping and multiline secrets.
      for (const span of spans.reverse()) {
        const newlines = text.slice(span.start, span.end).match(/\n/g)?.length ?? 0;
        text = text.slice(0, span.start) + "[REDACTED:secret]" + "\n".repeat(newlines) + text.slice(span.end);
      }
      let extracted: MemoryCandidate[];
      try {
        extracted = await extractor.extract({
          projectId: this.project.defaultProjectId, transcript: text,
          tool: "repository-bootstrap", metadata: { repositoryBootstrap: true }, signal,
        });
      } finally {
        await serialize(async () => {
          for (const diagnostics of providerDiagnostics.splice(0)) {
            await this.diagnostic(
              diagnostics.errors.length > 0 ? "warning" : "info",
              diagnostics.errors.length > 0 ? "EXTRACTION_PROVIDER_ERROR" : "EXTRACTION_COMPLETE",
              `Extraction processed ${diagnostics.chunks} chunk(s): ${diagnostics.candidatesExtracted} candidate(s) extracted, ${diagnostics.errors.length} error(s).`,
              {
                chunks: diagnostics.chunks, totalPromptTokens: diagnostics.totalPromptTokens,
                totalCompletionTokens: diagnostics.totalCompletionTokens, candidatesExtracted: diagnostics.candidatesExtracted,
                errors: diagnostics.errors.map((error) => ({ chunk: error.chunk, message: "Repository provider request failed." })),
              },
            );
          }
        });
      }
      if (signal.aborted) return;
      const remainingCandidates = Math.max(0, candidateLimit - (record.extractedCandidateCount ?? 0));
      const boundedCandidates = extracted.slice(0, remainingCandidates);
      record.extractedCandidateCount = (record.extractedCandidateCount ?? 0) + boundedCandidates.length;
      if (boundedCandidates.length < extracted.length) record.outputLimitReached = true;
      const verified: MemoryCandidate[] = [];
      for (const candidate of boundedCandidates) {
        const excerpt = candidate.source.excerpt;
        const offset = excerpt ? text.indexOf(excerpt) : -1;
        if (!candidate.source.evidenceClassification || !excerpt || excerpt.trim().length < 10 || excerpt.length > 280 || offset < 0 ||
          text.indexOf(excerpt, offset + 1) !== -1 ||
          [candidate.content, candidate.reason, ...candidate.tags, excerpt].some(value => secretDetector.containsSecretInAnyCase(value))) {
          record.rejectedCount++;
          await serialize(() => this.diagnostic("warning", "REPOSITORY_EVIDENCE_REJECTED", "An extracted proposal was discarded because its evidence was missing, ambiguous, or unsafe."));
          continue;
        }
        const startLine = text.slice(0, offset).split("\n").length;
        const endLine = startLine + excerpt.replace(/\n$/, "").split("\n").length - 1;
        const history = !workingFile || matchesSnapshot
          ? await this.scanner.history(snapshot, path, startLine, endLine)
          : { historyStatus: "unavailable" as const, commits: [] };
        const prs: NonNullable<MemoryCandidate["source"]["repository"]>["pullRequests"] = [];
        let pullRequestStatus: "resolved" | "not_requested" | "unavailable" = record.lookupPullRequests ? "resolved" : "not_requested";
        if (record.lookupPullRequests) {
          if (history.commits.length === 0) pullRequestStatus = "unavailable";
          for (const commit of history.commits) {
            let lookup = prCache.get(commit.sha);
            if (!lookup) {
              lookup = await this.scanner.pullRequests(commit.sha);
              prCache.set(commit.sha, lookup);
            }
            if (lookup.pullRequestStatus === "unavailable") pullRequestStatus = "unavailable";
            for (const pr of lookup.pullRequests) if (!prs.some((existing) => existing.url === pr.url)) prs.push(pr);
          }
        }
        if (history.historyStatus !== "available" || pullRequestStatus === "unavailable") {
          await serialize(() => this.diagnostic("warning", "REPOSITORY_HISTORY_INCOMPLETE", "Repository evidence has incomplete Git history or unavailable PR attribution. No introduction date was inferred."));
        }
        verified.push({
          ...candidate, id: createId("cand"), projectId: this.project.defaultProjectId,
          recommendedAction: "ask_user",
          source: {
            kind: "import", tool: "repository-bootstrap",
            repository: {
              ...(record.runId ? { runId: record.runId } : {}),
              evidenceClassification: candidate.source.evidenceClassification,
              filePath: path, startLine, endLine, snapshotCommit: snapshot, observedAt: nowIso(),
              ...(workingFile ? {
                contentHash: workingFile.contentHash, workingTree: true,
                ...(matchesSnapshot ? {} : { uncommitted: true }),
              } : {}),
              attribution: "line_history", ...history, pullRequestStatus, pullRequests: prs,
            },
          },
        });
      }
      await serialize(async () => {
        const result = await this.project.pipeline.processStructured(this.project.defaultProjectId, verified, { requireReview: true });
        record.pendingCount += result.pending.length;
        record.rejectedCount += result.rejected.length;
        record.scannedFiles++;
        record.processedFiles.push(path);
        record.updatedAt = nowIso();
        await this.store.save(record);
      });
    }
    await serialize(() => this.project.relationshipService.syncInferred(this.project.defaultProjectId));
  }

  private emptyRecord(): RepositoryBootstrapRecord {
    return { state: "consent_required", updatedAt: nowIso(), processedFiles: [], scannedFiles: 0, skippedFiles: 0, pendingCount: 0, rejectedCount: 0 };
  }

  private destination(): string {
    if (!this.config.enabled || this.config.provider === "mock") return "No repository extractor configured";
    const base = this.config.baseUrl ?? (this.config.provider === "anthropic"
      ? "https://api.anthropic.com" : "https://api.openai.com/v1");
    try {
      const url = new URL(base);
      return `${url.origin}${url.pathname} (${this.config.provider}, ${this.config.model ?? "provider default model"})`;
    } catch {
      return "Invalid extraction destination; correct the daemon configuration";
    }
  }

  private diagnostic(severity: "info" | "warning" | "error", code: string, message: string, details?: Record<string, unknown>): Promise<void> {
    return this.project.diagnosticsLogStore.append({
      id: createId("diag"), projectId: this.project.defaultProjectId, severity, code,
      message, operation: "repository_bootstrap", source: "core", createdAt: nowIso(),
      ...(details === undefined ? {} : { details }),
    });
  }
}

function invalid(message: string): OpenMembraneError {
  return new OpenMembraneError({ code: "VALIDATION_ERROR", message });
}
