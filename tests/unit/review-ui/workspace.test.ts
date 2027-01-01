import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { candidate, entry } from "../helpers";

async function setupWorkspace(captureEvents = false) {
  const html = await readFile(resolve("apps", "review-ui", "public", "index.html"), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!script) throw new Error("Expected workspace script.");
  const makeElement = () => ({
    innerHTML: "", textContent: "", value: "", options: [], disabled: false, hidden: false,
    classList: { add: vi.fn(), remove: vi.fn() },
    setAttribute: vi.fn(), removeAttribute: vi.fn(), focus: vi.fn(),
    querySelectorAll: () => [],
  });
  const elements = new Map<string, ReturnType<typeof makeElement>>();
  function element(id: string) {
    let result = elements.get(id);
    if (!result) { result = makeElement(); elements.set(id, result); }
    return result;
  }
  const queueButtons = [makeElement(), makeElement()];
  const nav = makeElement();
  const listeners = new Map<string, () => Promise<void>>();
  const window = {
    confirm: vi.fn(() => true), prompt: vi.fn<() => string | null>(() => ""),
    matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
    addEventListener: (name: string, listener: () => Promise<void>) => { listeners.set(name, listener); },
  };
  const context = createContext({
    document: {
      getElementById: element,
      querySelector: () => nav,
      querySelectorAll: (selector: string) => selector === "#tab-pending button" ? queueButtons : [],
    },
    URLSearchParams,
    fetch: async () => ({ ok: true, json: async () => [] }),
    ...(captureEvents ? { window } : {}),
  });
  runInContext(script, context);
  await runInContext("loadMemories()", context);
  const api = vi.fn<(path: string, options?: unknown) => Promise<unknown>>(async () => []);
  context.apiRequest = api;
  const realShowToast = context.showToast as (message: string, type: string) => void;
  context.showToast = vi.fn();
  context.window = window;
  return { context, element, api, queueButtons, nav, listeners, realShowToast, html };
}

describe("review workspace bootstrap accessibility", () => {
  const runningStatus = {
    state: "running", runId: "run-1", canScan: false, plannedFileCount: 2, processedFileCount: 1,
    extractionDestination: "http://localhost:11434/v1", message: "Scanning.",
  };
  const completedStatus = {
    ...runningStatus, state: "completed", outcome: "completed", pendingCount: 3, scannedFiles: 2, skippedFiles: 0,
    rejectedCount: 0, message: "Scan complete.",
  };

  function serve(api: ReturnType<typeof vi.fn>, status: () => unknown, runs: unknown[] = []): void {
    api.mockImplementation(async (path: string) => path.startsWith("/api/repository/bootstrap/runs") ? { runs } : status());
  }

  it("labels the section by its heading and announces state transitions through a single status region", async () => {
    const { context, api, element, html } = await setupWorkspace();
    context.setTimeout = vi.fn();
    expect(html).toContain('<section class="bootstrap-section" aria-labelledby="bootstrap-title">');
    expect(html).toMatch(/<div id="repository-bootstrap">/);
    expect(html).toMatch(/id="repository-bootstrap-status" class="sr-only" role="status"/);
    let status: unknown = runningStatus;
    serve(api, () => status);
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap-status").textContent).toBe("");
    expect(element("repository-bootstrap").innerHTML).not.toContain('role="status"');
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap-status").textContent).toBe("");
    status = completedStatus;
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap-status").textContent).toBe("Repository scan finished. 3 proposals queued for review.");
  });

  it("restores keyboard focus to the same control after a poll re-render and falls back to the heading", async () => {
    const { context, api, element } = await setupWorkspace();
    context.setTimeout = vi.fn();
    serve(api, () => runningStatus);
    const target = element("repository-bootstrap") as ReturnType<typeof element> & { contains?: () => boolean };
    target.contains = () => true;
    const cancel = Object.assign(element("bootstrap-cancel"), { id: "bootstrap-cancel", dataset: {} });
    context.document.activeElement = cancel;
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap").innerHTML).toContain('id="bootstrap-cancel"');
    expect(cancel.focus).toHaveBeenCalledTimes(1);
    cancel.disabled = true;
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("bootstrap-title").focus).toHaveBeenCalledTimes(1);
  });

  it("groups file choices in a fieldset, keeps the PR lookup choice and separates history entries readably", async () => {
    const { context, api, element } = await setupWorkspace();
    const file = { path: "rules.ts", size: 20, contentHash: "a".repeat(64), tracked: true, modified: false, category: "source" };
    serve(api, () => ({
      state: "consent_required", canScan: true, consentToken: "a".repeat(64), availableFiles: [file],
      extractionDestination: "Local model", message: "Repository scan",
      history: { runCount: 1, activeBaselineMemories: 0, pendingBaselineCandidates: 1 },
    }), [{
      runId: "run-1", state: "completed", outcome: "completed", source: "working_tree", budget: "standard",
      startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:00.000Z", partialCoverage: false,
      coverage: { planned: 1, analysed: 1, skipped: 0, failed: 0, excluded: 0, reasons: {} },
      candidates: { extracted: 1, pending: 1, rejected: 0, conflicts: 0, duplicates: 0, filtered: 0, reasons: {} },
    }]);
    (element("bootstrap-pr-lookup") as ReturnType<typeof element> & { checked?: boolean }).checked = true;
    await runInContext("loadRepositoryBootstrap()", context);
    const html = element("repository-bootstrap").innerHTML;
    expect(html).toContain('<fieldset class="bootstrap-files"><legend>Repository files to scan</legend>');
    expect(html).toMatch(/<input id="bootstrap-pr-lookup" type="checkbox" checked>/);
    expect(html).toContain("</strong> &mdash; ");
    expect(html).not.toContain("</strong> ? ");
  });

  it("routes toast text to text-only alert and status announcers outside the dismissible toast stacks", async () => {
    const { context, element, realShowToast, html } = await setupWorkspace();
    expect(html).toContain('<div id="toast-alerts" class="toast-stack"></div><div id="toast-messages" class="toast-stack"></div>');
    expect(html).toContain('<p id="toast-alert-announcer" class="sr-only" role="alert" aria-atomic="true"></p>');
    expect(html).toContain('<p id="toast-status-announcer" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></p>');
    context.document.createElement = () => ({ appendChild: vi.fn(), remove: vi.fn() });
    context.setTimeout = vi.fn();
    const alerts = Object.assign(element("toast-alerts"), { appendChild: vi.fn() });
    const messages = Object.assign(element("toast-messages"), { appendChild: vi.fn() });
    realShowToast("Could not save", "error");
    realShowToast("Saved", "success");
    expect(alerts.appendChild).toHaveBeenCalledTimes(1);
    expect(messages.appendChild).toHaveBeenCalledTimes(1);
    expect(element("toast-alert-announcer").textContent).toBe("Could not save");
    expect(element("toast-status-announcer").textContent).toBe("Saved");
  });

  it("keeps disclosures open with stable focus targets across bootstrap re-renders", async () => {
    const { context, api, element } = await setupWorkspace();
    context.setTimeout = vi.fn();
    serve(api, () => ({ ...runningStatus, history: { runCount: 1, activeBaselineMemories: 0, pendingBaselineCandidates: 0 } }), [{
      runId: "run-1", state: "completed", outcome: "completed", source: "working_tree", budget: "standard",
      startedAt: "2026-01-01T00:00:00.000Z", partialCoverage: false,
      coverage: { planned: 1, analysed: 1, skipped: 0, failed: 0, excluded: 0, reasons: {} },
      candidates: { extracted: 1, pending: 1, rejected: 0, conflicts: 0, duplicates: 0, filtered: 0, reasons: {} },
    }]);
    const target = element("repository-bootstrap") as ReturnType<typeof element> & { contains?: () => boolean };
    target.contains = () => true;
    await runInContext("loadRepositoryBootstrap()", context);
    expect(target.innerHTML).toContain('<details id="bootstrap-history" ><summary id="bootstrap-history-summary">Scan history</summary>');
    target.querySelectorAll = ((selector: string) => selector === "details[id]" ? [{ id: "bootstrap-history", open: true }] : []) as unknown as () => never[];
    const summary = Object.assign(element("bootstrap-history-summary"), { id: "bootstrap-history-summary", dataset: {} });
    context.document.activeElement = summary;
    await runInContext("loadRepositoryBootstrap()", context);
    expect(target.innerHTML).toContain('<details id="bootstrap-history" open><summary id="bootstrap-history-summary">');
    expect(summary.focus).toHaveBeenCalledTimes(1);
    expect(element("bootstrap-title").focus).not.toHaveBeenCalled();
  });

  it("announces progress milestones once without repeating unchanged counts", async () => {
    const { context, api, element } = await setupWorkspace();
    context.setTimeout = vi.fn();
    let status = { ...runningStatus, plannedFileCount: 8, processedFileCount: 0 };
    serve(api, () => status);
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap-status").textContent).toBe("");
    status = { ...status, processedFileCount: 2 };
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap-status").textContent).toBe("Repository scan 25% complete: 2 of 8 files processed.");
    element("repository-bootstrap-status").textContent = "";
    status = { ...status, processedFileCount: 3 };
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap-status").textContent).toBe("");
    status = { ...status, processedFileCount: 4 };
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap-status").textContent).toBe("Repository scan 50% complete: 4 of 8 files processed.");
  });

  it("moves focus to the bootstrap heading before rendering a refresh error", async () => {
    const { context, api, element } = await setupWorkspace();
    api.mockRejectedValue(new Error("Daemon unavailable"));
    const target = element("repository-bootstrap") as ReturnType<typeof element> & { contains?: () => boolean };
    target.contains = () => true;
    context.document.activeElement = Object.assign(element("bootstrap-cancel"), { id: "bootstrap-cancel", dataset: {} });
    const heading = element("bootstrap-title");
    heading.focus.mockImplementation(() => { expect(target.innerHTML).not.toContain("Daemon unavailable"); });
    await runInContext("loadRepositoryBootstrap()", context);
    expect(heading.focus).toHaveBeenCalledTimes(1);
    expect(target.innerHTML).toContain("Daemon unavailable");
  });
});

describe("review workspace", () => {
  it("refreshes the visible overview queue after a bootstrap completes", async () => {
    const { context, api, element } = await setupWorkspace();
    const file = { path: "rules.ts", size: 20, contentHash: "a".repeat(64), tracked: true, modified: false, category: "source" };
    context.document.querySelectorAll = (selector: string) => selector === 'input[name="bootstrap-file"]:checked'
      ? [{ dataset: { path: "rules.ts" } }] : [];
    api.mockImplementation(async (path, options) => {
      if (path.startsWith("/api/repository/bootstrap?")) return {
        state: "consent_required", canScan: true, consentToken: "a".repeat(64), availableFiles: [file],
        extractionDestination: "Local model", message: "Repository scan",
      };
      if (path === "/api/repository/bootstrap/plan") return {
        selectionToken: "b".repeat(64), files: [file], inputBytes: 20, estimatedTokens: 5, omittedFiles: 0,
      };
      if (path === "/api/repository/bootstrap" && options) return { state: "completed", pendingCount: 1 };
      return path === "/api/candidates" ? [candidate()] : [];
    });
    await runInContext("loadRepositoryBootstrap();", context);
    await runInContext("planRepositoryBootstrap()", context);
    await runInContext("decideRepositoryBootstrap('accept')", context);
    expect(element("overview-pending").innerHTML).toContain("1 proposal needs a decision");
  });

  it("polls a running scan started elsewhere until it finishes, then refreshes the queue", async () => {
    const { context, api, element } = await setupWorkspace();
    const timers: Array<() => Promise<void>> = [];
    context.setTimeout = (callback: () => Promise<void>) => { timers.push(callback); return timers.length; };
    let state = "running";
    api.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/repository/bootstrap?")) return {
        state, runId: "run-1", consentToken: "a".repeat(64), canScan: true, extractionDestination: "Local model",
        message: "Scanning", processedFileCount: state === "running" ? 1 : 2, plannedFileCount: 2,
      };
      return path === "/api/candidates" ? [candidate()] : { runs: [] };
    });
    await runInContext("loadRepositoryBootstrap()", context);
    expect(element("repository-bootstrap").innerHTML).toContain("Cancel this scan");
    expect(timers).toHaveLength(1);
    state = "completed";
    await timers.shift()!();
    expect(element("repository-bootstrap").innerHTML).not.toContain("Cancel this scan");
    expect(api.mock.calls.some(([path]) => path === "/api/candidates")).toBe(true);
    expect(timers).toHaveLength(0);
  });

  it("shows the planned snapshot instead of the previous run's snapshot", async () => {
    const { context, api, element } = await setupWorkspace();
    const file = { path: "rules.ts", size: 20, contentHash: "a".repeat(64), tracked: true, modified: false, category: "source" };
    context.document.querySelectorAll = (selector: string) => selector === 'input[name="bootstrap-file"]:checked'
      ? [{ dataset: { path: "rules.ts" } }] : [];
    api.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/repository/bootstrap?")) return {
        state: "completed", canScan: true, consentToken: "a".repeat(64), snapshotCommit: "b".repeat(40),
        availableFiles: [file], extractionDestination: "Local model", message: "Done",
      };
      if (path === "/api/repository/bootstrap/plan") return {
        selectionToken: "d".repeat(64), snapshotCommit: "c".repeat(40), files: [file], inputBytes: 20, estimatedTokens: 5, omittedFiles: 0,
      };
      return { runs: [] };
    });
    await runInContext("loadRepositoryBootstrap()", context);
    await runInContext("planRepositoryBootstrap()", context);
    const html = element("repository-bootstrap").innerHTML;
    expect(html).toContain("c".repeat(40));
    expect(html).not.toContain("b".repeat(40));
  });

  it("keeps the queue badge on the full queue while filtering one scan's proposals", async () => {
    const { context, api, element } = await setupWorkspace();
    api.mockImplementation(async (path: string) => path === "/api/candidates" ? [candidate({ id: "cand_a" }), candidate({ id: "cand_b" })] : []);
    runInContext("candidateRunId = 'run-1'", context);
    await runInContext("loadCandidates()", context);
    expect(element("pending-tab-btn").innerHTML).toContain('aria-label="2 proposals"');
    expect(element("pending-summary").innerHTML).toContain("0 proposals awaiting review from this repository scan");
  });

  it.each(["consent_required", "declined", "failed"])("shows the current destination, snapshot and consent controls in %s without starting a scan", async state => {
    const { context, api, element } = await setupWorkspace();
    const destination = state === "declined" ? "https://changed-provider.example/v1" : "http://localhost:11434/v1";
    api.mockImplementation(async (path: string) => path.startsWith("/api/repository/bootstrap/runs") ? { runs: [] } : {
      state, consentToken: "a".repeat(64), canScan: true, snapshotCommit: "b".repeat(40),
      extractionDestination: destination, message: "Scan existing code?",
    });
    await runInContext("loadRepositoryBootstrap()", context);
    const html = element("repository-bootstrap").innerHTML;
    expect(html).toContain(destination);
    expect(html).toContain("b".repeat(40));
    expect(html).toContain(state === "consent_required" ? "Allow scan and extract proposals" : "Allow scan retry");
    if (state === "declined") expect(html).not.toContain("Do not scan");
    else expect(html).toContain("Do not scan");
    expect(api.mock.calls).toEqual([["/api/repository/bootstrap?source=working_tree"], ["/api/repository/bootstrap/runs?limit=10"]]);
    expect(html).toContain('<option value="working_tree" selected>');
  });

  it("shows the latest outcome, existing baseline knowledge and bounded scan history", async () => {
    const { context, api, element } = await setupWorkspace();
    api.mockImplementation(async (path: string) => path.startsWith("/api/repository/bootstrap/runs") ? { runs: [{
      runId: "run-1", state: "failed", outcome: "rate_limited", source: "snapshot", budget: "standard",
      startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:01:00.000Z", partialCoverage: true,
      coverage: { planned: 4, analysed: 1, skipped: 3, failed: 0, excluded: 2, reasons: {} },
      candidates: { extracted: 2, pending: 1, rejected: 0, conflicts: 1, duplicates: 0, filtered: 0, reasons: {} },
    }] } : {
      state: "failed", outcome: "rate_limited", consentToken: "a".repeat(64), canScan: true, snapshotCommit: "b".repeat(40),
      extractionDestination: "http://localhost:11434/v1", message: "Scan failed.", scannedFiles: 1, skippedFiles: 3,
      pendingCount: 1, rejectedCount: 0, maxRetries: 2,
      history: { runCount: 1, activeBaselineMemories: 5, pendingBaselineCandidates: 1 },
    });
    await runInContext("loadRepositoryBootstrap()", context);
    const html = element("repository-bootstrap").innerHTML;
    expect(html).toContain("Rate limited");
    expect(html).toContain("5 approved repository memories");
    expect(html).toContain("1 of 4 analysed");
    expect(html).toContain("1 conflicts");
    expect(html).toContain("partial coverage");
  });

  it("labels uncommitted working-tree evidence without claiming Git attribution", async () => {
    const { context } = await setupWorkspace();
    context.evidenceSource = { repository: {
      filePath: "rules.ts", startLine: 1, endLine: 1, snapshotCommit: "a".repeat(40),
      observedAt: "2026-11-28T00:00:00Z", contentHash: "c".repeat(64), workingTree: true, uncommitted: true,
      historyStatus: "unavailable", commits: [], pullRequestStatus: "not_requested", pullRequests: [],
    } };
    const html = runInContext("repositoryEvidenceHtml({ source: evidenceSource })", context) as string;
    expect(html).toContain("uncommitted or untracked working-tree content");
    expect(html).toContain("c".repeat(64));
    expect(html).toContain("No Git attribution is claimed");
  });

  it("displays evidence as line history, escapes paths, and keeps missing PRs explicit", async () => {
    const { context } = await setupWorkspace();
    context.evidenceSource = { repository: {
      filePath: "<script>.ts", startLine: 2, endLine: 3, snapshotCommit: "a".repeat(40),
      observedAt: "2026-11-28T00:00:00Z", historyStatus: "shallow",
      commits: [{ sha: "b".repeat(40), committedAt: "2020-01-02T00:00:00Z" }],
      pullRequestStatus: "unavailable", pullRequests: [],
    } };
    const html = runInContext("repositoryEvidenceHtml({ source: evidenceSource })", context) as string;
    expect(html).toContain("&lt;script&gt;.ts:2-3");
    expect(html).toContain("do not prove when");
    expect(html).toContain("History is shallow");
    expect(html).toContain("No PR was inferred");
    expect(html).toContain('data-freshness="unavailable"');
    expect(html).not.toContain("Edited by a user");
  });

  it.each([
    ["unchanged", "still matches", "Observed"],
    ["changed", "no longer matches", "Originally observed"],
    ["missing", "no longer exists", "Originally observed"],
    ["unavailable", "could not be checked", "Originally observed"],
  ])("labels %s evidence freshness without presenting stale evidence as verified", async (state, wording, observed) => {
    const { context } = await setupWorkspace();
    context.evidenceItem = { evidenceFreshness: state, source: { repository: {
      filePath: "rules.ts", startLine: 1, endLine: 1, snapshotCommit: "a".repeat(40),
      observedAt: "2026-11-28T00:00:00Z", userEditedAt: "2026-11-29T00:00:00Z", historyStatus: "available",
      commits: [], pullRequestStatus: "not_requested", pullRequests: [],
    } } };
    const html = runInContext("repositoryEvidenceHtml(evidenceItem)", context) as string;
    expect(html).toContain(`data-freshness="${state}"`);
    expect(html).toContain(wording);
    expect(html).toContain(`${observed} `);
    expect(html).toContain("Edited by a user");
    if (state !== "unchanged") expect(html).toContain(state === "unavailable" ? "could not be checked" : "unverified");
  });

  it.each([false, true])("refreshes visible overview after a background memory mutation (supersede: %s)", async supersede => {
    const { context, api, element } = await setupWorkspace();
    let finish!: (value: unknown) => void;
    context.form = { dataset: { view: "memories-content", memoryId: "mem_1" }, querySelectorAll: () => [] };
    context.FormData = class { get() { return ""; } };
    context.loadMemories = vi.fn(async () => {});
    context.loadStaleMemories = vi.fn(async () => {});
    api.mockImplementation(async (_path, options) => options
      ? new Promise(resolve => { finish = resolve; })
      : []);
    runInContext("currentTab = 'memories'", context);
    const mutation = runInContext(`mutateMemory(form, ${supersede})`, context) as Promise<void>;
    runInContext("currentTab = 'overview'", context);
    finish(entry());
    await mutation;
    expect(element("overview-stale").innerHTML).toContain("No active memories older than 6 months");
    expect(element("overview-pending").innerHTML).toContain("No proposals waiting");
  });

  it("refreshes visible overview and its badge after a graph decision", async () => {
    const { context, api, element, listeners } = await setupWorkspace(true);
    context.loadMemories = vi.fn(async () => {});
    element("pending-tab-btn").innerHTML = "Outdated badge";
    element("overview-pending").innerHTML = "Outdated queue";
    api.mockResolvedValue([]);
    const listener = listeners.get("review-graph-candidates-mutated");
    expect(listener).toBeDefined();
    await listener!();
    expect(element("overview-pending").innerHTML).toContain("No proposals waiting");
    expect(element("pending-tab-btn").innerHTML).toBe("Review queue");
  });

  it("shows unavailable queue data separately from a successful empty older-memory result", async () => {
    const { context, api, element } = await setupWorkspace();
    api.mockImplementation(async path => {
      if (path === "/api/candidates") throw new Error("Daemon unavailable (diagnostic: diag_42)");
      return [];
    });
    await runInContext("loadOverview()", context);
    expect(element("overview-pending").innerHTML).toContain("Daemon unavailable");
    expect(element("overview-pending").innerHTML).toContain("Try again");
    expect(element("overview-pending").innerHTML).not.toContain("No proposals waiting");
    expect(element("pending-tab-btn").innerHTML).toContain("Queue unavailable");
    expect(element("overview-stale").innerHTML).toContain("No active memories older than 6 months");
  });

  it("ignores superseded older memories and outdated overview responses", async () => {
    const { context, api, element } = await setupWorkspace();
    let complete!: (value: unknown) => void;
    api.mockImplementation(async path => path === "/api/candidates"
      ? new Promise(resolve => { complete = resolve; })
      : [entry(), entry({ status: "superseded" })]);
    const older = runInContext("loadOverview()", context) as Promise<void>;
    api.mockResolvedValue([]);
    await runInContext("loadOverview()", context);
    complete([candidate()]);
    await older;
    expect(element("overview-pending").innerHTML).toContain("No proposals waiting");
    expect(element("overview-stale").innerHTML).toContain("No active memories older than 6 months");
    api.mockImplementation(async path => path === "/api/candidates" ? [] : [entry(), entry({ status: "superseded" })]);
    await runInContext("loadOverview()", context);
    expect(element("overview-stale").innerHTML).toContain("1 active memory has");
  });

  it.each([
    { oldLoader: "loadOverview()", newLoader: "loadCandidates()", oldError: false },
    { oldLoader: "loadOverview()", newLoader: "loadCandidates()", oldError: true },
    { oldLoader: "loadCandidates()", newLoader: "loadOverview()", oldError: false },
    { oldLoader: "loadCandidates()", newLoader: "loadOverview()", oldError: true },
  ])("keeps the newest badge across $oldLoader and $newLoader (old error: $oldError)", async ({ oldLoader, newLoader, oldError }) => {
    const { context, api, element } = await setupWorkspace();
    let complete!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    let queueFetches = 0;
    api.mockImplementation(async path => {
      if (path !== "/api/candidates") return [];
      if (++queueFetches === 1) return new Promise((resolve, reject) => { complete = resolve; fail = reject; });
      if (!oldError) throw new Error("Latest queue unavailable");
      return [candidate(), candidate({ id: "cand_2" })];
    });
    const oldRequest = runInContext(oldLoader, context) as Promise<void>;
    await runInContext(newLoader, context);
    const badge = element("pending-tab-btn").innerHTML;
    expect(badge).toContain(oldError ? 'aria-label="2 proposals"' : 'aria-label="Queue unavailable"');
    if (oldError) fail(new Error("Obsolete queue failure"));
    else complete([candidate()]);
    await oldRequest;
    expect(element("pending-tab-btn").innerHTML).toBe(badge);
  });

  it("does not let an overview started during approval overwrite the post-approval badge", async () => {
    const { context, api, element } = await setupWorkspace();
    let completeApproval!: (value: unknown) => void;
    let completeOverview!: (value: unknown) => void;
    let queueFetches = 0;
    runInContext("currentTab = 'pending'", context);
    api.mockImplementation(async (path, options) => {
      if (options) return new Promise(resolve => { completeApproval = resolve; });
      if (path === "/api/candidates" && ++queueFetches === 1) {
        return new Promise(resolve => { completeOverview = resolve; });
      }
      return [];
    });
    const approval = runInContext("approveCandidate('cand_1')", context) as Promise<void>;
    const overview = runInContext("loadOverview()", context) as Promise<void>;
    completeApproval({ ok: true, memory: entry() });
    await approval;
    expect(element("pending-tab-btn").innerHTML).toBe("Review queue");
    completeOverview([candidate()]);
    await overview;
    expect(element("pending-tab-btn").innerHTML).toBe("Review queue");
    expect(element("pending-content").innerHTML).toContain("You are all caught up");
  });

  it("explains secret blocking, escapes proposal data, and disables ineligible bulk approval", async () => {
    const { context, api, element } = await setupWorkspace();
    api.mockResolvedValue([candidate({
      id: "cand_'quoted", sensitivity: "secret", content: "<script>unsafe</script>", reason: "<evidence>",
    })]);
    await runInContext("loadCandidates()", context);
    const queue = element("pending-content").innerHTML;
    expect(queue).toContain("Approval blocked");
    expect(queue).toContain('onclick="approveCandidate(this.dataset.id)" disabled');
    expect(queue).toContain('data-id="cand_&#39;quoted"');
    expect(queue).toContain("&lt;script&gt;unsafe&lt;/script&gt;");
    expect(queue).toContain("&lt;evidence&gt;");
    expect(queue).toContain("Coding rule");
    expect(element("approve-all").disabled).toBe(true);
    expect(element("reject-all").disabled).toBe(false);
  });

  it("prevents duplicate decisions and refreshes the queue and cached views after saving", async () => {
    const { context, api, queueButtons, element } = await setupWorkspace();
    let complete!: (value: unknown) => void;
    api.mockImplementation(async (_path, options) => options
      ? new Promise(resolve => { complete = resolve; })
      : []);
    runInContext("currentTab = 'pending'; tabsLoaded.overview = true; tabsLoaded.memories = true", context);
    const decision = runInContext("approveCandidate('cand_1')", context) as Promise<void>;
    expect(queueButtons.every(button => button.disabled)).toBe(true);
    await runInContext("approveCandidate('cand_1')", context);
    expect(api).toHaveBeenCalledTimes(1);
    complete({ ok: true, memory: entry() });
    await decision;
    expect(api).toHaveBeenLastCalledWith("/api/candidates");
    expect(element("pending-content").innerHTML).toContain("You are all caught up");
    expect(element("approve-all").disabled).toBe(true);
    expect(element("page-title").focus).toHaveBeenCalled();
    expect(runInContext("tabsLoaded.overview || tabsLoaded.memories", context)).toBe(false);
  });

  it("does not submit canceled bulk approval or canceled rejection", async () => {
    const { context, api } = await setupWorkspace();
    context.window.confirm.mockReturnValue(false);
    context.window.prompt.mockReturnValue(null);
    await runInContext("approveAllCandidates()", context);
    await runInContext("rejectAllCandidates()", context);
    await runInContext("rejectCandidate('cand_1')", context);
    expect(api).not.toHaveBeenCalled();
  });

  it("keeps a failed decision visible as an error and recovers queue controls", async () => {
    const { context, api, element } = await setupWorkspace();
    api.mockImplementation(async (_path, options) => {
      if (options) throw new Error("Publication failed (diagnostic: diag_9)");
      return [candidate()];
    });
    runInContext("currentTab = 'pending'", context);
    await runInContext("approveCandidate('cand_1')", context);
    expect(context.showToast).toHaveBeenCalledWith("Publication failed (diagnostic: diag_9)", "error");
    expect(element("approve-all").disabled).toBe(false);
    expect(element("pending-content").innerHTML).not.toContain('onclick="approveCandidate(this.dataset.id)" disabled');
  });

  it.each([
    { publication: {}, type: "success", message: "Memory approved and saved." },
    { publication: { kind: "published" }, type: "success", message: "A team proposal was published for review." },
    {
      publication: { kind: "rejected", message: "The accepted memory cannot be published safely." },
      type: "error", message: "Team publication failed: The accepted memory cannot be published safely. No retry is scheduled.",
    },
    {
      publication: { kind: "retry_scheduled", nextAttemptAt: "2030-01-01T12:00:00Z" },
      type: "error", message: "Team publication failed; a retry is scheduled",
    },
    {
      publication: { kind: "retry_deferred", nextAttemptAt: "2030-01-01T12:00:00Z" },
      type: "error", message: "Team publication is deferred",
    },
  ])("reports the actual single approval outcome ($publication.kind)", async ({ publication, type, message }) => {
    const { context, api, element } = await setupWorkspace();
    runInContext("currentTab = 'pending'", context);
    api.mockImplementation(async (_path, options) => options ? { ok: true, memory: { ...entry(), ...publication } } : []);
    await runInContext("approveCandidate('cand_1')", context);
    expect(context.showToast).toHaveBeenCalledWith(expect.stringContaining(message), type);
    if (type === "error") {
      expect(context.showToast).not.toHaveBeenCalledWith(expect.anything(), "success");
    }
    if ("nextAttemptAt" in publication) {
      expect(context.showToast).toHaveBeenCalledWith(expect.stringContaining("2030"), "error");
    }
    expect(element("pending-content").innerHTML).toContain("You are all caught up");
  });

  it("reports mixed bulk publication outcomes separately and retains escaped failure details", async () => {
    const { context, api, element } = await setupWorkspace();
    runInContext("currentTab = 'pending'", context);
    api.mockImplementation(async (_path, options) => options ? {
      approved: 4,
      outcomes: [
        entry({ id: "local" }),
        { ...entry({ id: "team" }), kind: "published" },
        { ...entry({ id: "retry" }), kind: "retry_scheduled", nextAttemptAt: "2030-01-01T12:00:00Z" },
        { ...entry({ id: "deferred" }), kind: "retry_deferred", nextAttemptAt: "2030-01-02T12:00:00Z" },
        { ...entry({ id: "failed" }), kind: "rejected", message: "Invalid <memory>" },
      ],
      skipped: [{ candidateId: "secret", reason: "Secret <proposal>" }],
    } : []);
    await runInContext("approveAllCandidates()", context);
    expect(context.showToast).toHaveBeenCalledWith(
      expect.stringContaining("Saved: 1; team proposals published: 1; retries scheduled: 1; retries deferred: 1; publication failures: 1; skipped: 1."),
      "error",
    );
    const result = element("review-result").innerHTML;
    expect(result).toContain("Bulk review result");
    expect(result).toContain("failed: Team publication failed: Invalid &lt;memory&gt; No retry is scheduled.");
    expect(result).toContain("secret: Skipped. Secret &lt;proposal&gt;");
    expect(result).toContain("deferred: Team publication is deferred");
    expect(result).not.toContain("Invalid <memory>");
  });

  it("reports a fully rejected bulk publication as failure, not approval", async () => {
    const { context, api } = await setupWorkspace();
    runInContext("currentTab = 'pending'", context);
    api.mockImplementation(async (_path, options) => options ? {
      approved: 0, skipped: [],
      outcomes: [{ ...entry(), kind: "rejected", message: "Not configured." }],
    } : []);
    await runInContext("approveAllCandidates()", context);
    expect(context.showToast).toHaveBeenCalledWith(expect.stringContaining("publication failures: 1"), "error");
    expect(context.showToast).not.toHaveBeenCalledWith(expect.anything(), "success");
  });

  const refreshedViews = [
    { loader: "loadAudit()", target: "audit-content", input: null, response: [{ entityId: "fresh-result", type: "memory_saved" }] },
    { loader: "loadDiagnostics()", target: "diagnostics-content", input: "diag-severity", response: [{ code: "fresh-result", severity: "error" }] },
    { loader: "loadStaleMemories()", target: "stale-content", input: "stale-months", response: [entry({ content: "fresh-result" })] },
  ];

  it.each(refreshedViews.flatMap(view => [false, true].map(oldError => ({ ...view, oldError }))))(
    "ignores outdated $loader responses (old error: $oldError)",
    async ({ loader, target, input, response, oldError }) => {
      const { context, api, element } = await setupWorkspace();
      let complete!: (value: unknown) => void;
      let fail!: (error: Error) => void;
      api.mockImplementationOnce(() => new Promise((resolve, reject) => { complete = resolve; fail = reject; }));
      if (input) element(input).value = input === "stale-months" ? "6" : "warning";
      const oldRequest = runInContext(loader, context) as Promise<void>;
      if (input) element(input).value = input === "stale-months" ? "3" : "error";
      if (oldError) api.mockResolvedValueOnce(response);
      else api.mockRejectedValueOnce(new Error("fresh-error"));
      await runInContext(loader, context);
      const latest = element(target).innerHTML;
      expect(latest).toContain(oldError ? "fresh-result" : "fresh-error");
      if (oldError) fail(new Error("obsolete-error"));
      else complete(response);
      await oldRequest;
      expect(element(target).innerHTML).toBe(latest);
      expect(element(target).innerHTML).not.toContain("obsolete-error");
      if (input) {
        expect(api.mock.calls[0]?.[0]).toContain(input === "stale-months" ? "staleAfterMonths=6" : "severity=warning");
        expect(api.mock.calls[1]?.[0]).toContain(input === "stale-months" ? "staleAfterMonths=3" : "severity=error");
      }
    },
  );

  it("guides team connection with escaped repository data, disclosures, and replacement confirmation", async () => {
    const { context, api, element } = await setupWorkspace();
    api.mockImplementation(async (path, options) => {
      if (path === "/api/team/onboarding") return {
        gh: { available: true }, git: { available: true }, authenticated: true, account: "octocat",
        loginCommand: "gh auth login --hostname github.com --web",
        connection: { repository: { host: "github.com", owner: "acme", name: "old" }, repositoryInitialized: true },
      };
      if (String(path).startsWith("/api/team/repositories")) return {
        kind: "listed", page: 1, nextPage: 2, complete: false,
        repositories: [{ owner: "acme", name: "<new>", archived: false, canPush: true }],
      };
      if (path === "/api/team/status") return { mode: "github_team", repository: statusRepository, repositoryInitialized: true };
      if (path === "/api/team/validate") return {
        kind: "valid", state: "empty", repository: { host: "github.com", owner: "acme", name: "<new>", defaultBranch: "main" },
      };
      if (path === "/api/team/connect") return {
        kind: "connected", config: { repository: { host: "github.com", owner: "acme", name: "<new>" } },
        sent: (options as { body: string }).body,
      };
      return [];
    });
    let statusRepository = { host: "github.com", owner: "acme", name: "old" };
    await runInContext("loadTeam()", context);
    expect(element("team-repositories").innerHTML).toContain("acme/&lt;new&gt;");
    expect(element("team-repositories").innerHTML).toContain("Next page");
    expect(element("team-status").innerHTML).toContain("Shared memory available: unverified");
    await runInContext("validateTeamRepository('acme/<new>')", context);
    const review = element("team-validation").innerHTML;
    expect(review).toContain("never reads, stores, or transmits your GitHub token");
    expect(review).toContain("currently connected to github.com/acme/old");
    expect(review).not.toContain("<new>");
    context.window.confirm.mockReturnValueOnce(false);
    const button = { disabled: false };
    context.button = button;
    await runInContext("connectTeamRepository(button, true)", context);
    expect(api).not.toHaveBeenCalledWith("/api/team/connect", expect.anything());
    await runInContext("connectTeamRepository(button, true)", context);
    const connect = api.mock.calls.find(([path]) => path === "/api/team/connect");
    expect(JSON.parse((connect?.[1] as { body: string }).body)).toEqual({
      repository: { host: "github.com", owner: "acme", name: "<new>" }, confirmReplace: true,
    });
    expect(context.showToast).toHaveBeenCalledWith(expect.stringContaining("could not confirm"), "error");
    expect(context.showToast).not.toHaveBeenCalledWith(expect.anything(), "success");

    statusRepository = { host: "github.com", owner: "acme", name: "<new>" };
    await runInContext("validateTeamRepository('acme/<new>')", context);
    await runInContext("connectTeamRepository(button, false)", context);
    expect(context.showToast).toHaveBeenCalledWith("Connected to acme/<new>.", "success");
  });

  it("updates navigation and focus without discarding existing views", async () => {
    const { context, element, nav } = await setupWorkspace();
    runInContext("tabsLoaded.memories = true; switchTab('memories')", context);
    expect(nav.setAttribute).toHaveBeenCalledWith("aria-current", "page");
    expect(element("page-title").textContent).toBe("Saved memories");
    expect(element("page-title").focus).toHaveBeenCalledOnce();
    expect(element("tab-memories").classList.add).toHaveBeenCalledWith("active");
  });
});

describe("contradictions between proposals and saved memories", () => {
  const proposal = candidate({ id: "cand_new", content: "Use <b>Angular</b>." });
  const conflict = {
    candidate: proposal, conflictToken: "token-1",
    conflicts: [{ kind: "alternative", memory: entry({ id: "mem_old", content: "Use React." }) }],
  };

  async function setupQueue(items: unknown[] = [proposal], conflicts: () => Promise<unknown> = async () => [conflict]) {
    const workspace = await setupWorkspace();
    workspace.context.document.querySelector = () => ({ hidden: false, textContent: "" });
    workspace.api.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/candidates/conflicts")) return conflicts();
      return path === "/api/candidates" ? items : { resolution: "keep_existing" };
    });
    await runInContext("loadCandidates()", workspace.context);
    return { ...workspace, queue: workspace.element("pending-content") };
  }

  it("shows both sides with the possible decisions instead of a plain approval", async () => {
    const plain = candidate({ id: "cand_plain", content: "Keep files focused." });
    const { queue } = await setupQueue([proposal, plain]);
    const [, contradicting, other] = queue.innerHTML.split("<article");
    expect(contradicting).toContain("Use React.");
    expect(contradicting).toContain("Use &lt;b&gt;Angular&lt;/b&gt;.");
    expect(contradicting).not.toContain("<b>Angular");
    expect(contradicting).not.toContain("approveCandidate(");
    for (const resolution of ["keep_existing", "replace_existing", "keep_both", "merge"]) expect(contradicting).toContain(`'${resolution}'`);
    expect(other).toContain("approveCandidate(");
    expect(other).not.toContain("resolveConflict(");
  });

  it("offers only the rejection for a secret proposal", async () => {
    const secret = { ...proposal, sensitivity: "secret" };
    const { queue } = await setupQueue([secret], async () => [{ ...conflict, candidate: secret }]);
    expect(queue.innerHTML).toMatch(/'keep_existing'\)" >/);
    expect(queue.innerHTML).toMatch(/'replace_existing'\)" disabled>/);
    expect(queue.innerHTML).toMatch(/'keep_both'\)" disabled>/);
    expect(queue.innerHTML).not.toContain("'merge'");
  });

  it("keeps the queue usable when contradictions cannot be loaded", async () => {
    const { queue } = await setupQueue([proposal], async () => { throw new Error("Unavailable"); });
    expect(queue.innerHTML).toContain("could not be checked");
    expect(queue.innerHTML).toContain("approveCandidate(");
  });

  it("sends the decision for the version the reviewer saw", async () => {
    const { context, api } = await setupQueue();
    await runInContext("resolveConflict({ id: 'cand_new', token: 'token-1' }, 'merge', 'Use the shared guide.')", context);
    const [, options] = api.mock.calls.find(([path]) => path === "/api/candidates/cand_new/resolve")!;
    expect(JSON.parse((options as { body: string }).body))
      .toEqual({ resolution: "merge", conflictToken: "token-1", content: "Use the shared guide." });
  });

  it("keeps the merged text until the merge is saved", async () => {
    const { context, api, queue } = await setupQueue();
    runInContext("mergeDrafts.set('cand_new', 'Use the <shared> guide.')", context);
    const respond = api.getMockImplementation()!;
    api.mockImplementation(async (path: string) => {
      if (path.endsWith("/resolve")) throw new Error("Refused");
      return respond(path);
    });
    const merge = "resolveConflict({ id: 'cand_new', token: 'token-1' }, 'merge', 'Use the <shared> guide.')";
    await runInContext(merge, context);
    expect(queue.innerHTML).toContain("required>Use the &lt;shared&gt; guide.</textarea>");
    expect(queue.innerHTML).toContain('class="candidate-edit" open>');
    api.mockImplementation(async (path: string) => path.endsWith("/resolve") ? { resolution: "merge", memory: entry() } : respond(path));
    await runInContext(merge, context);
    expect(queue.innerHTML).not.toContain("&lt;shared&gt; guide.</textarea>");
  });

  it.each([
    { title: "a refused edit", conflictResolution: undefined, error: { code: "MEMORY_CONFLICT" } },
    { title: "an outdated decision", conflictResolution: { resolution: "keep_both", conflictToken: "old" }, error: { code: "VALIDATION_ERROR" } },
  ])("shows the other memory and its current token after $title", async ({ conflictResolution, error }) => {
    const { context, api } = await setupWorkspace();
    const panel = { innerHTML: "" };
    context.form = {
      dataset: { memoryId: "mem_edit", view: "memories-content", dirty: "true" },
      querySelector: () => panel, querySelectorAll: () => [],
    };
    context.FormData = class { get(name: string) { return name === "tags" ? "ui" : name; } };
    context.decision = conflictResolution;
    api.mockImplementation(async (path: string) => {
      if (path.endsWith("/preview")) return { conflicts: conflict.conflicts, conflictToken: "token-2" };
      throw Object.assign(new Error("Refused."), error);
    });
    await runInContext("updateMemory(form, decision)", context);
    expect(panel.innerHTML).toContain("Use React.");
    expect(panel.innerHTML).toContain('data-token="token-2"');
    expect(context.form.dataset.dirty).toBe("true");
  });
});
