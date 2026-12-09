import { createHash } from "node:crypto";
import { bootstrapRunStates, classifyExtractionFailure, OpenMembraneError, SecretDetector } from "@openmembrane/core";
import type {
  BootstrapOutcome, BootstrapRunState, ExtractionConfig, ExtractionDiagnostics, ExtractionFailureKind, MemoryCandidate, MemoryExtractor,
  OpenMembraneErrorCode, RepositoryBootstrapDecision, RepositoryBootstrapHistory, RepositoryBootstrapPlan,
  RepositoryBootstrapRecord, RepositoryBootstrapRunSummary, RepositoryBootstrapStatus,
} from "@openmembrane/core";
import { RepositoryBootstrapStore } from "@openmembrane/storage";
import { createId, nowIso } from "@openmembrane/shared";
import type { ProjectState } from "./factory";
import { RepositoryScanner, repositoryScanLimits } from "./RepositoryScanner";
import { evidenceFingerprint, redactRepositoryText } from "./repositoryEvidence";
import type { CommandRunner } from "./collaboration/GitHubCli";

type SerializePersistence = <T>(operation: () => Promise<T>) => Promise<T>;
const bootstrapLimits = {
  standard: { candidates: 400, durationMs: 5 * 60_000 },
  expanded: { candidates: 800, durationMs: 10 * 60_000 },
} as const;
const maxRetries = 3;
const expandedCaps = { files: 200, fileBytes: 128 * 1024, totalBytes: 4 * 1024 * 1024 } as const;
const unreadableMessage = "None of the selected files could be read. Refresh the scope and retry explicitly.";
const failureOutcomes: Record<ExtractionFailureKind, BootstrapOutcome> = {
  rate_limited: "rate_limited", timeout: "timeout", unsupported_capability: "unsupported_capability",
  invalid_output: "invalid_provider_output", provider_error: "provider_error",
};
const outcomeMessages: Partial<Record<BootstrapOutcome, string>> = {
  findings: "Repository scan completed within its file and byte limits. Review the proposed facts before they become active.",
  no_findings: "Repository scan analysed every selected file but found no durable facts to propose.",
  all_filtered: "Repository scan extracted facts, but every one was filtered as a duplicate or for missing, ambiguous, or unsafe evidence.",
  partial: "Repository scan completed with partial coverage: some selected files could not be read. Review the proposals and run history.",
  unsupported_capability: "The configured model or provider does not support repository extraction. Choose a compatible model and retry explicitly.",
  invalid_provider_output: "The provider returned output that is not valid repository extraction JSON. Partial proposals remain pending; retry explicitly.",
  rate_limited: "The provider rate-limited repository extraction. Partial proposals remain pending; wait, then retry explicitly.",
  timeout: "A provider request timed out. Partial proposals remain pending; retry explicitly.",
  provider_error: "Repository extraction failed. Partial proposals remain pending; check the extractor and retry.",
  unreadable_files: unreadableMessage,
  changed_files: "A selected file changed after preview, so the scan stopped. Refresh the scope and confirm again.",
  interrupted: "The repository scan was interrupted (for example by a daemon restart). Partial proposals remain pending; retry explicitly.",
};
const prerequisiteMessages = {
  git_repository: "This project folder is not inside a Git repository, so no files were discovered or scanned. Repository scans rely on Git to apply ignore rules: run `git init` in the project root, commit the files you want analysed, and refresh. OpenMembrane never scans every file in a non-Git folder.",
  initial_commit: "This Git repository has no commits yet, so no files were scanned. Commit the files you want analysed and refresh.",
} as const;

export class RepositoryBootstrapService {
  private readonly store: RepositoryBootstrapStore;
  private readonly scanner: RepositoryScanner;
  private readonly scopeKey: string;
  private active = false;
  private activeRun: { runId: string; controller: AbortController; timedOut: boolean } | undefined;

  constructor(
    private readonly project: Pick<ProjectState, "storageDir" | "storageBackend" | "projectRoot" | "defaultProjectId" | "pipeline" | "diagnosticsLogStore" | "relationshipService" | "repositoryBootstrapRunStore" | "memoryStore" | "pendingCandidateStore">,
    private readonly config: ExtractionConfig,
    private readonly extractor: (onDiagnostics: (diagnostics: ExtractionDiagnostics) => void) => MemoryExtractor,
    runner: CommandRunner,
  ) {
    this.store = new RepositoryBootstrapStore(project.storageDir, project.defaultProjectId, project.projectRoot, project.storageBackend);
    this.scanner = new RepositoryScanner(project.projectRoot, runner, project.storageDir);
    const rootKey = process.platform === "win32" ? project.projectRoot.toLowerCase() : project.projectRoot;
    this.scopeKey = createHash("sha256").update(JSON.stringify([project.defaultProjectId, rootKey])).digest("hex");
  }

  /** Lists persisted run summaries newest first without starting a scan. */
  async listRuns(input: { limit?: number; runId?: string } = {}): Promise<{ runs: RepositoryBootstrapRunSummary[] }> {
    await this.reconcileInterrupted();
    const runs = await this.project.repositoryBootstrapRunStore.list(this.project.defaultProjectId, this.scopeKey);
    const filtered = input.runId === undefined ? runs : runs.filter(run => run.runId === input.runId);
    return { runs: filtered.slice(0, input.limit ?? filtered.length) };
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
    serialize: SerializePersistence = (operation) => operation(),
  ): Promise<{ status: RepositoryBootstrapStatus; currentSnapshot: string | undefined }> {
    // Git discovery stays outside the store queue; reconciliation and store reads go through it.
    const snapshot = await this.scanner.snapshot();
    const record = await serialize(() => includePreview ? this.reconcileInterrupted() : this.store.read());
    // Progress polls need no file preview, and building one would hold the store queue on large repositories.
    const withPreview = includePreview && record?.state !== "running";
    const preview = snapshot && withPreview
      ? await this.scanner.previewFiles(snapshot, 128 * 1024, source) : { files: [], omitted: 0 };
    const prerequisite = snapshot ? undefined : await this.scanner.prerequisite();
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
    const terminal = state === "completed" || state === "failed" || state === "cancelled";
    const outcome: BootstrapOutcome | undefined = state === "running" ? undefined
      : terminal && record?.outcome ? record.outcome
      : state === "declined" ? "consent_refused"
      : !enabled ? "missing_provider"
      : !snapshot || (withPreview && preview.files.length === 0) ? "no_eligible_files"
      : undefined;
    return { currentSnapshot: snapshot, status: {
      state, ...(record?.runId ? { runId: record.runId } : {}), source, consentToken: token,
      ...(reportedSnapshot ? { snapshotCommit: reportedSnapshot } : {}),
      extractionDestination: destination, canScan: snapshot !== undefined && enabled,
      ...(prerequisite ? { prerequisite } : {}),
      message: record?.timeLimitExceeded ? "Repository scan reached its time limit. Partial proposals remain pending; retry explicitly."
        : record?.outputLimitReached ? "Repository scan reached its candidate limit. Partial proposals remain pending; review them or retry explicitly."
        : terminal && record?.outcome && outcomeMessages[record.outcome] ? outcomeMessages[record.outcome]!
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
      ...(outcome ? { outcome } : {}),
      ...(includePreview ? { history: await serialize(() => this.history()) } : {}),
    } };
  }

  async plan(input: {
    selectedPaths: string[];
    budget?: "standard" | "expanded";
    confirmExpandedBudget?: boolean;
    source?: "snapshot" | "working_tree";
  }): Promise<RepositoryBootstrapPlan> {
    const snapshotCommit = await this.scanner.snapshot();
    if (!snapshotCommit) throw invalid(prerequisiteMessages[await this.scanner.prerequisite()], "BOOTSTRAP_PREREQUISITE");
    const budget = input.budget ?? "standard";
    const source = input.source ?? "working_tree";
    if (budget === "expanded" && input.confirmExpandedBudget !== true) {
      throw invalid("Confirm the expanded scan budget explicitly before planning this selection.", "BOOTSTRAP_CONSENT_REQUIRED");
    }
    const caps = budget === "expanded" ? expandedCaps : repositoryScanLimits;
    if (!Array.isArray(input.selectedPaths) || input.selectedPaths.length === 0 ||
      input.selectedPaths.length > caps.files || new Set(input.selectedPaths).size !== input.selectedPaths.length) {
      throw invalid(`Select between 1 and ${caps.files} distinct eligible files.`);
    }
    const preview = await this.scanner.previewFiles(snapshotCommit, caps.fileBytes, source, new Set(input.selectedPaths));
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
    const { status, currentSnapshot } = await this.evaluate(input.source ?? "working_tree", true, serialize);
    let plan: RepositoryBootstrapPlan | undefined;
    if (input.decision !== "decline") {
      if (!input.selectionToken || !input.selectedPaths) {
        throw invalid("Preview and confirm a selected file scope before scanning the repository.", "BOOTSTRAP_CONSENT_REQUIRED");
      }
      plan = await this.plan({
        selectedPaths: input.selectedPaths,
        ...(input.budget === undefined ? {} : { budget: input.budget }),
        ...(input.confirmExpandedBudget === undefined ? {} : { confirmExpandedBudget: input.confirmExpandedBudget }),
        ...(input.source === undefined ? {} : { source: input.source }),
      });
      if (plan.snapshotCommit !== currentSnapshot || plan.selectionToken !== input.selectionToken) {
        throw invalid("Selected file contents or scope changed. Review the refreshed preview and confirm again.", "BOOTSTRAP_CONSENT_REQUIRED", "changed_files");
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
        if (controller.signal.aborted) this.finishAborted(record, run.timedOut);
        else if (record.outputLimitReached) this.finish(record, "failed", "budget_exhausted", "candidates");
        else if (record.scannedFiles === 0 && record.skippedFiles > 0) {
          this.finish(record, "failed", "unreadable_files");
          record.diagnosticId = await this.diagnostic("warning", "REPOSITORY_SCAN_FAILED", unreadableMessage, { outcome: "unreadable_files" });
        } else this.finish(record, "completed", this.completedOutcome(record));
        if (run.timedOut) record.diagnosticId = await this.diagnostic("warning", "REPOSITORY_SCAN_TIME_LIMIT", "Repository extraction reached its time limit. Partial proposals remain pending for review.");
        await this.saveRecord(record);
      });
    } catch (error) {
      if (controller.signal.aborted) {
        await serialize(async () => {
          this.finishAborted(record, run.timedOut);
          if (run.timedOut) record.diagnosticId = await this.diagnostic("warning", "REPOSITORY_SCAN_TIME_LIMIT", "Repository extraction reached its time limit. Partial proposals remain pending for review.");
          await this.saveRecord(record);
        });
        return (await this.evaluate(input.source ?? "working_tree", true, serialize)).status;
      }
      await serialize(async () => {
        this.finish(record, "failed", record.outcome);
        record.diagnosticId = await this.diagnostic("error", "REPOSITORY_SCAN_FAILED", "Repository extraction failed. Partial proposals remain pending; check the extractor and retry.",
          record.outcome ? { outcome: record.outcome } : undefined);
        await this.saveRecord(record);
      });
      if (error instanceof OpenMembraneError && record.outcome && error.details?.runId === undefined) {
        throw new OpenMembraneError({
          code: error.code, message: error.message, safeMessage: error.safeMessage, cause: error,
          details: { ...error.details, outcome: error.details?.outcome ?? record.outcome, runId: record.runId },
        });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      this.active = false;
      this.activeRun = undefined;
    }
    return (await this.evaluate(input.source ?? "working_tree", true, serialize)).status;
  }

  async cancel(runId: string, serialize: SerializePersistence = operation => operation()): Promise<RepositoryBootstrapStatus> {
    await serialize(async () => {
      if (!this.activeRun || this.activeRun.runId !== runId) {
        throw invalid("The requested repository scan is not currently running.");
      }
      this.activeRun.controller.abort();
      const record = await this.store.read();
      if (record?.runId === runId && record.state === "running") {
        this.finish(record, "cancelled", "cancelled");
        await this.saveRecord(record);
      }
    });
    // Reconciliation and history reads must queue behind the aborted scan's final checkpoint write.
    return (await this.evaluate("working_tree", true, serialize)).status;
  }

  private async admit(
    input: RepositoryBootstrapDecision,
    status: RepositoryBootstrapStatus,
    plan?: RepositoryBootstrapPlan,
  ): Promise<{ status: RepositoryBootstrapStatus } | { record: RepositoryBootstrapRecord }> {
    if (this.active) throw invalid("A repository scan is already running.");
    // `status` was evaluated before queuing; another request may have finished a scan since, so decide on persisted state.
    const previous = await this.store.read();
    const state = previous?.state ?? "consent_required";
    if (input.decision === "decline") {
      if (state === "completed") return { status: await this.status() };
      await this.store.save({
        ...(previous ?? this.emptyRecord()), state: "declined", updatedAt: nowIso(),
      });
      await this.diagnostic("info", "REPOSITORY_SCAN_DECLINED", "Repository scanning was declined; no files were read or sent.", { outcome: "consent_refused" });
      return { status: await this.status() };
    }
    if (input.consentToken !== status.consentToken) {
      throw invalid("The repository snapshot or extraction destination changed. Read the scan status and confirm consent again.", "BOOTSTRAP_CONSENT_REQUIRED");
    }
    if (!status.canScan || !plan) throw invalid(status.message, "BOOTSTRAP_PREREQUISITE", status.outcome);
    if (state === "completed" && input.decision !== "retry") return { status: await this.status() };
    if (state !== "consent_required" && input.decision !== "retry") {
      throw invalid("Use an explicit retry to start a new repository scan after the initial decision.");
    }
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
      startedAt: nowIso(), updatedAt: nowIso(),
      failedFiles: 0, duplicateCount: 0, conflictCount: 0, skipReasons: {},
      excludedReasons: {
        ...(status.availableFiles.length > plan.files.length ? { not_selected: status.availableFiles.length - plan.files.length } : {}),
        ...(status.omittedFiles > 0 ? { preview_limit: status.omittedFiles } : {}),
      },
    };
    // Claim ownership first so concurrent status reads never reconcile this live run as interrupted.
    this.active = true;
    try {
      await this.saveRecord(record);
    } catch (error) {
      this.active = false;
      throw error;
    }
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
        await serialize(() => this.saveRecord(record));
        return;
      }
      const workingFile = workingTree
        ? await this.scanner.readWorkingFile(path, record.budget === "expanded" ? 128 * 1024 : repositoryScanLimits.fileBytes, undefined, undefined, snapshot)
        : undefined;
      const raw = workingTree ? workingFile?.content : await this.scanner.read(snapshot, path);
      if (workingFile && workingFile.contentHash !== record.contentHashes?.[path]) {
        record.skippedFiles++;
        increment(record.skipReasons ??= {}, "changed");
        record.outcome = "changed_files";
        throw invalid("A selected file changed after preview. No updated source was submitted; refresh the scope and confirm again.", "BOOTSTRAP_CONSENT_REQUIRED", "changed_files");
      }
      if (raw === undefined) {
        await serialize(async () => {
          record.skippedFiles++;
          increment(record.skipReasons ??= {}, "unreadable");
          record.processedFiles.push(path);
          await this.saveRecord(record);
        });
        continue;
      }
      // Attribute history only to content that matches the pinned snapshot blob.
      const committed = workingFile?.tracked && !workingFile.modified
        ? await this.scanner.read(snapshot, path).catch(() => undefined)
        : undefined;
      const matchesSnapshot = committed !== undefined && committed.replace(/\r\n/g, "\n") === raw.replace(/\r\n/g, "\n");
      const text = redactRepositoryText(raw, secretDetector);
      let extracted: MemoryCandidate[];
      try {
        extracted = await extractor.extract({
          projectId: this.project.defaultProjectId, transcript: text,
          tool: "repository-bootstrap", metadata: { repositoryBootstrap: true }, signal,
        });
      } catch (error) {
        if (!signal.aborted) {
          record.failedFiles = (record.failedFiles ?? 0) + 1;
          record.outcome = failureOutcomes[classifyExtractionFailure(error)];
        }
        throw error;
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
                errors: diagnostics.errors.map((error) => ({ chunk: error.chunk, message: "Repository provider request failed.", ...(error.kind ? { kind: error.kind } : {}) })),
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
        if (signal.aborted) return;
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
        const evidenceHash = evidenceFingerprint(text, startLine, endLine);
        const history = !workingFile || matchesSnapshot
          ? await this.scanner.history(snapshot, path, startLine, endLine)
          : { historyStatus: "unavailable" as const, commits: [] };
        if (signal.aborted) return;
        const prs: NonNullable<MemoryCandidate["source"]["repository"]>["pullRequests"] = [];
        let pullRequestStatus: "resolved" | "not_requested" | "unavailable" = record.lookupPullRequests ? "resolved" : "not_requested";
        if (record.lookupPullRequests) {
          if (history.commits.length === 0) pullRequestStatus = "unavailable";
          for (const commit of history.commits) {
            if (signal.aborted) return;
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
          // Only `content` passes policy raw-code/length checks, so provider free text never reaches storage.
          // Path-free because GitHub Team publication shares `reason`; the location stays in local `source.repository`.
          reason: "Proposed from verified repository evidence during repository bootstrap.",
          tags: [...new Set(candidate.tags.filter(tag => /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(tag)))].slice(0, 8),
          source: {
            kind: "import", tool: "repository-bootstrap",
            repository: {
              ...(record.runId ? { runId: record.runId } : {}),
              evidenceClassification: candidate.source.evidenceClassification,
              filePath: path, startLine, endLine, snapshotCommit: snapshot, observedAt: nowIso(),
              ...(workingFile ? {
                workingTree: true,
                ...(matchesSnapshot ? {} : { uncommitted: true }),
              } : {}),
              ...(evidenceHash ? { evidenceHash } : {}),
              attribution: "line_history", ...history, pullRequestStatus, pullRequests: prs,
            },
          },
        });
      }
      if (signal.aborted) return;
      const persisted = await serialize(async () => {
        // Cancellation or the deadline can fire while waiting for the queue; never persist after abort.
        if (signal.aborted) return false;
        const result = await this.project.pipeline.processStructured(this.project.defaultProjectId, verified, { requireReview: true });
        record.pendingCount += result.pending.length;
        record.rejectedCount += result.rejected.length;
        record.conflictCount = (record.conflictCount ?? 0) + result.pending.filter(item => (item.conflictWith?.length ?? 0) > 0).length;
        record.duplicateCount = (record.duplicateCount ?? 0) + result.rejected.filter(item => item.duplicateOf !== undefined).length;
        record.scannedFiles++;
        record.processedFiles.push(path);
        record.updatedAt = nowIso();
        await this.saveRecord(record);
        return true;
      });
      if (!persisted) return;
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

  private async diagnostic(severity: "info" | "warning" | "error", code: string, message: string, details?: Record<string, unknown>): Promise<string> {
    const id = createId("diag");
    await this.project.diagnosticsLogStore.append({
      id, projectId: this.project.defaultProjectId, severity, code,
      message, operation: "repository_bootstrap", source: "core", createdAt: nowIso(),
      ...(details === undefined ? {} : { details }),
    });
    return id;
  }

  private finish(record: RepositoryBootstrapRecord, state: BootstrapRunState, outcome?: BootstrapOutcome, budgetLimit?: "candidates" | "duration"): void {
    record.state = state;
    if (outcome) record.outcome = outcome;
    if (budgetLimit) record.budgetLimit = budgetLimit;
    record.updatedAt = nowIso();
    record.endedAt = record.updatedAt;
  }

  private finishAborted(record: RepositoryBootstrapRecord, timedOut: boolean): void {
    if (timedOut) {
      record.timeLimitExceeded = true;
      this.finish(record, "failed", "budget_exhausted", "duration");
    } else {
      this.finish(record, "cancelled", "cancelled");
    }
  }

  private completedOutcome(record: RepositoryBootstrapRecord): BootstrapOutcome {
    if (record.skippedFiles > 0) return "partial";
    if ((record.extractedCandidateCount ?? 0) === 0) return "no_findings";
    return record.pendingCount === 0 ? "all_filtered" : "findings";
  }

  /** Persists the current record and upserts its bounded run summary. */
  private async saveRecord(record: RepositoryBootstrapRecord): Promise<void> {
    await this.store.save(record);
    const summary = this.summarize(record);
    if (summary) await this.project.repositoryBootstrapRunStore.save(this.project.defaultProjectId, this.scopeKey, summary);
  }

  private summarize(record: RepositoryBootstrapRecord): RepositoryBootstrapRunSummary | undefined {
    if (!record.runId || !record.snapshotCommit || !record.selectionToken || !(bootstrapRunStates as readonly string[]).includes(record.state)) return undefined;
    const budget = record.budget ?? "standard";
    const caps = budget === "expanded" ? expandedCaps : repositoryScanLimits;
    const planned = record.selectedPaths?.length ?? 0;
    const conflicts = record.conflictCount ?? 0;
    const duplicates = record.duplicateCount ?? 0;
    const excludedReasons = record.excludedReasons ?? {};
    return {
      runId: record.runId, state: record.state as BootstrapRunState,
      ...(record.outcome ? { outcome: record.outcome } : {}),
      ...(record.budgetLimit ? { budgetLimit: record.budgetLimit } : {}),
      startedAt: record.startedAt ?? record.updatedAt, updatedAt: record.updatedAt,
      ...(record.endedAt ? { endedAt: record.endedAt } : {}),
      source: record.source ?? "snapshot", snapshotCommit: record.snapshotCommit,
      selectionFingerprint: record.selectionToken, budget,
      limits: {
        maxFiles: caps.files, maxFileBytes: caps.fileBytes, maxTotalBytes: caps.totalBytes,
        maxCandidates: bootstrapLimits[budget].candidates, maxDurationSeconds: bootstrapLimits[budget].durationMs / 1000,
      },
      coverage: {
        planned, analysed: record.scannedFiles, skipped: record.skippedFiles, failed: record.failedFiles ?? 0,
        excluded: Object.values(excludedReasons).reduce((total, count) => total + count, 0),
        skipReasons: { ...(record.skipReasons ?? {}) }, excludedReasons: { ...excludedReasons },
      },
      candidates: {
        extracted: record.extractedCandidateCount ?? 0,
        pending: Math.max(0, record.pendingCount - conflicts), conflicts, duplicates,
        filtered: Math.max(0, record.rejectedCount - duplicates),
      },
      partialCoverage: record.state !== "running" && record.scannedFiles < planned,
      retryCount: record.retryCount ?? 0,
      ...(record.diagnosticId ? { diagnosticId: record.diagnosticId } : {}),
    };
  }

  /** Recover terminal summaries before marking ownerless running entries interrupted. */
  private async reconcileInterrupted(): Promise<RepositoryBootstrapRecord | undefined> {
    const record = await this.store.read();
    if (this.active) return record;
    if (record?.state === "running") {
      this.finish(record, "failed", "interrupted");
      record.diagnosticId = await this.diagnostic("warning", "REPOSITORY_SCAN_INTERRUPTED", "A repository scan was interrupted. Review its partial proposals and retry explicitly.", { outcome: "interrupted" });
      await this.saveRecord(record);
    }
    const projectId = this.project.defaultProjectId;
    const runStore = this.project.repositoryBootstrapRunStore;
    const runs = await runStore.list(projectId, this.scopeKey);
    if (this.active) return record;
    const summary = record && this.summarize(record);
    if (summary && summary.state !== "running") {
      const saved = runs.find(run => run.runId === summary.runId);
      if (!saved || saved.state === "running") await runStore.save(projectId, this.scopeKey, summary);
    }
    for (const run of runs) {
      if (run.state !== "running" || run.runId === summary?.runId) continue;
      const updatedAt = nowIso();
      await runStore.save(projectId, this.scopeKey, {
        ...run, state: "failed", outcome: "interrupted", updatedAt, endedAt: updatedAt,
        partialCoverage: run.coverage.analysed < run.coverage.planned,
      });
    }
    return record;
  }

  private async history(): Promise<RepositoryBootstrapHistory> {
    const projectId = this.project.defaultProjectId;
    const [runs, memories, pending] = await Promise.all([
      this.project.repositoryBootstrapRunStore.list(projectId, this.scopeKey),
      this.project.memoryStore.list(projectId),
      this.project.pendingCandidateStore.list(projectId),
    ]);
    // GitHub Team imports rewrite the tool to "github" but keep repository provenance.
    const baseline = (source: { tool?: string; repository?: unknown } | undefined): boolean =>
      source?.tool === "repository-bootstrap" || source?.repository !== undefined;
    return {
      runCount: runs.length,
      ...(runs[0] ? { latestRun: runs[0] } : {}),
      activeBaselineMemories: memories.filter(memory => memory.status === "active" && baseline(memory.source)).length,
      pendingBaselineCandidates: pending.filter(candidate => baseline(candidate.source)).length,
    };
  }
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function invalid(message: string, code: OpenMembraneErrorCode = "VALIDATION_ERROR", outcome?: BootstrapOutcome): OpenMembraneError {
  return new OpenMembraneError({ code, message, ...(outcome ? { details: { outcome } } : {}) });
}
