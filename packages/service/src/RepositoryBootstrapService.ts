import { createHash } from "node:crypto";
import { OpenMembraneError, SecretDetector } from "@openmembrane/core";
import type {
  ExtractionConfig, ExtractionDiagnostics, MemoryCandidate, MemoryExtractor, RepositoryBootstrapDecision,
  RepositoryBootstrapRecord, RepositoryBootstrapStatus,
} from "@openmembrane/core";
import { RepositoryBootstrapStore } from "@openmembrane/storage";
import { createId, nowIso } from "@openmembrane/shared";
import type { ProjectState } from "./factory";
import { RepositoryScanner } from "./RepositoryScanner";
import type { CommandRunner } from "./collaboration/GitHubCli";

type SerializePersistence = <T>(operation: () => Promise<T>) => Promise<T>;

export class RepositoryBootstrapService {
  private readonly store: RepositoryBootstrapStore;
  private readonly scanner: RepositoryScanner;
  private active = false;

  constructor(
    private readonly project: Pick<ProjectState, "storageDir" | "storageBackend" | "projectRoot" | "defaultProjectId" | "pipeline" | "diagnosticsLogStore" | "relationshipService">,
    private readonly config: ExtractionConfig,
    private readonly extractor: (onDiagnostics: (diagnostics: ExtractionDiagnostics) => void) => MemoryExtractor,
    runner: CommandRunner,
  ) {
    this.store = new RepositoryBootstrapStore(project.storageDir, project.defaultProjectId, project.projectRoot, project.storageBackend);
    this.scanner = new RepositoryScanner(project.projectRoot, runner);
  }

  async status(): Promise<RepositoryBootstrapStatus> {
    const snapshot = await this.scanner.snapshot();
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
      this.project.defaultProjectId, this.project.storageBackend, snapshot,
      this.config.provider, this.config.baseUrl, this.config.model, enabled,
    ])).digest("hex");
    const messages = {
      consent_required: "Scan committed code and documentation to propose existing facts? Nothing becomes active until approved.",
      declined: "Repository scanning was declined. Session memory continues normally.",
      running: "Extracting repository facts for review.",
      completed: "Repository scan completed within its file and byte limits. Review the proposed facts before they become active.",
      failed: "Repository scan failed or was interrupted. Partial proposals remain pending; retry explicitly.",
    };
    const reportedSnapshot = state === "completed" || state === "running" ? record?.snapshotCommit : snapshot;
    return {
      state, consentToken: token,
      ...(reportedSnapshot ? { snapshotCommit: reportedSnapshot } : {}),
      extractionDestination: destination, canScan: snapshot !== undefined && enabled,
      message: state === "completed" || state === "declined" || state === "failed" ? messages[state]
        : !snapshot ? "A committed Git repository root is required; no repository scan was performed."
        : !enabled ? "Configure a local or explicitly authorized LLM extractor in the daemon, then return to approve the repository scan."
          : messages[state],
      scannedFiles: record?.scannedFiles ?? 0, skippedFiles: record?.skippedFiles ?? 0,
      pendingCount: record?.pendingCount ?? 0, rejectedCount: record?.rejectedCount ?? 0,
    };
  }

  async decide(
    input: RepositoryBootstrapDecision,
    serialize: SerializePersistence = (operation) => operation(),
  ): Promise<RepositoryBootstrapStatus> {
    const admitted = await serialize(() => this.admit(input));
    if ("status" in admitted) return admitted.status;
    const record = admitted.record;
    try {
      await this.scan(record, serialize);
      await serialize(async () => {
        record.state = "completed";
        record.updatedAt = nowIso();
        await this.store.save(record);
      });
    } catch (error) {
      await serialize(async () => {
        record.state = "failed";
        record.updatedAt = nowIso();
        await this.store.save(record);
        await this.diagnostic("error", "REPOSITORY_SCAN_FAILED", "Repository extraction failed. Partial proposals remain pending; check the extractor and retry.");
      });
      throw error;
    } finally {
      this.active = false;
    }
    return serialize(() => this.status());
  }

  private async admit(input: RepositoryBootstrapDecision): Promise<{ status: RepositoryBootstrapStatus } | { record: RepositoryBootstrapRecord }> {
    const status = await this.status();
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
    if (!status.canScan || !status.snapshotCommit) throw invalid(status.message);
    if (status.state === "completed") return { status };
    if (status.state !== "consent_required" && input.decision !== "retry") {
      throw invalid("Use an explicit retry to resume a failed or previously declined repository scan.");
    }
    const previous = await this.store.read();
    const resume = previous?.consentToken === status.consentToken;
    const record: RepositoryBootstrapRecord = {
      ...(resume && previous ? previous : this.emptyRecord()),
      state: "running", consentToken: status.consentToken, snapshotCommit: status.snapshotCommit,
      lookupPullRequests: input.lookupPullRequests === true, updatedAt: nowIso(),
    };
    await this.store.save(record);
    this.active = true;
    return { record };
  }

  private async scan(record: RepositoryBootstrapRecord, serialize: SerializePersistence): Promise<void> {
    const snapshot = record.snapshotCommit!;
    const { paths, skipped } = await this.scanner.files(snapshot);
    record.skippedFiles = skipped + record.processedFiles.length - record.scannedFiles;
    const providerDiagnostics: ExtractionDiagnostics[] = [];
    const extractor = this.extractor((diagnostics) => { providerDiagnostics.push(diagnostics); });
    const secretDetector = new SecretDetector();
    const prCache = new Map<string, Awaited<ReturnType<RepositoryScanner["pullRequests"]>>>();
    for (const path of paths) {
      if (record.processedFiles.includes(path)) continue;
      const raw = await this.scanner.read(snapshot, path);
      if (raw === undefined) {
        await serialize(async () => {
          record.skippedFiles++;
          record.processedFiles.push(path);
          await this.store.save(record);
        });
        continue;
      }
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
          tool: "repository-bootstrap", metadata: { repositoryBootstrap: true },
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
      const verified: MemoryCandidate[] = [];
      for (const candidate of extracted) {
        const excerpt = candidate.source.excerpt;
        const offset = excerpt ? text.indexOf(excerpt) : -1;
        if (!excerpt || excerpt.trim().length < 10 || excerpt.length > 280 || offset < 0 ||
          text.indexOf(excerpt, offset + 1) !== -1 ||
          [candidate.content, candidate.reason, ...candidate.tags, excerpt].some(value => secretDetector.containsSecretInAnyCase(value))) {
          record.rejectedCount++;
          await serialize(() => this.diagnostic("warning", "REPOSITORY_EVIDENCE_REJECTED", "An extracted proposal was discarded because its evidence was missing, ambiguous, or unsafe."));
          continue;
        }
        const startLine = text.slice(0, offset).split("\n").length;
        const endLine = startLine + excerpt.replace(/\n$/, "").split("\n").length - 1;
        const history = await this.scanner.history(snapshot, path, startLine, endLine);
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
              filePath: path, startLine, endLine, snapshotCommit: snapshot, observedAt: nowIso(),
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
