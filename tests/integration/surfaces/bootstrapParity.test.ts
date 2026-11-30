import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmMemoryExtractor } from "@openmembrane/extractor-llm";
import { repositoryBootstrapPlanSchema, repositoryBootstrapRunsResponseSchema, repositoryBootstrapStatusSchema } from "@openmembrane/protocol";
import { createReviewUiContext } from "../../../apps/review-ui/src/context";
import { createReviewServer } from "../../../apps/review-ui/src/server";
import { fixtureExtract, materializeFixture, smallProjectFixture } from "../../fixtures/repositoryBootstrap";
import { setupSurfaceDaemon } from "./helpers";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const remote = { OPENMEMBRANE_EXTRACTION_PROVIDER: "llm", OPENMEMBRANE_EXTRACTION_ENABLED: "true" };
type CliFailure = { code: number; stdout: string; stderr: string };

async function setup() {
  vi.stubEnv("OPENMEMBRANE_EXTRACTION_PROVIDER", "llm");
  vi.stubEnv("OPENMEMBRANE_EXTRACTION_ENABLED", "true");
  vi.stubEnv("OPENMEMBRANE_EXTRACTION_BASE_URL", "http://127.0.0.1:9/v1");
  vi.stubEnv("OPENMEMBRANE_EXTRACTION_API_KEY", "unused-fixture-key");
  const extract = vi.spyOn(LlmMemoryExtractor.prototype, "extract").mockImplementation(fixtureExtract(smallProjectFixture));
  const fixture = await setupSurfaceDaemon();
  cleanup.push(() => fixture.close());
  await materializeFixture(smallProjectFixture, fixture.projectRoot);
  const context = await createReviewUiContext({ clientOptions: { ...fixture.clientOptions, env: { ...fixture.env, ...remote } } });
  const server = createReviewServer(context);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await context.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP address.");
  const ui = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const cliJson = async (args: string[]) => JSON.parse((await fixture.cli([...args, "--output", "json"], undefined, remote)).stdout) as unknown;
  return { ...fixture, ui, cliJson, extract };
}

describe("repository bootstrap Review UI and CLI parity", { timeout: 120_000 }, () => {
  it("drives one onboarding workflow through either surface with the same daemon results", async () => {
    const { ui, cli, cliJson, extract } = await setup();
    const selection = [...smallProjectFixture.selection];

    const uiStatus = repositoryBootstrapStatusSchema.parse((await ui("/api/repository/bootstrap")).body);
    const cliStatus = repositoryBootstrapStatusSchema.parse(await cliJson(["bootstrap", "status"]));
    expect(uiStatus).toMatchObject({ state: "consent_required", canScan: true });
    expect(cliStatus).toMatchObject({ state: uiStatus.state, canScan: uiStatus.canScan, consentToken: uiStatus.consentToken });
    expect(cliStatus.availableFiles?.map(file => file.path)).toEqual(uiStatus.availableFiles?.map(file => file.path));

    const uiPlan = repositoryBootstrapPlanSchema.parse((await ui("/api/repository/bootstrap/plan", "POST", { selectedPaths: selection })).body);
    const cliPlan = repositoryBootstrapPlanSchema.parse(await cliJson(["bootstrap", "plan", "--files", selection.join(",")]));
    expect(cliPlan.files.map(file => file.path)).toEqual(uiPlan.files.map(file => file.path));
    expect(cliPlan.selectionToken).toBe(uiPlan.selectionToken);
    expect(extract).not.toHaveBeenCalled();

    // Accept in the browser; inspect and finish the review from the terminal.
    const accepted = await ui("/api/repository/bootstrap", "POST", {
      decision: "accept", consentToken: uiStatus.consentToken, selectionToken: uiPlan.selectionToken, selectedPaths: selection,
    });
    expect(accepted.status).toBe(200);
    const completed = repositoryBootstrapStatusSchema.parse(accepted.body);
    expect(completed).toMatchObject({ state: "completed", scannedFiles: selection.length, runId: expect.any(String) });
    const runId = completed.runId!;

    const uiRuns = repositoryBootstrapRunsResponseSchema.parse((await ui("/api/repository/bootstrap/runs")).body);
    const cliRuns = repositoryBootstrapRunsResponseSchema.parse(await cliJson(["bootstrap", "runs"]));
    expect(cliRuns).toEqual(uiRuns);
    expect(uiRuns.runs[0]).toMatchObject({ runId, state: "completed" });

    const uiCandidates = (await ui(`/api/candidates?runId=${encodeURIComponent(runId)}`)).body as unknown as Array<{ id: string; updatedAt: string }>;
    const cliCandidates = await cliJson(["candidates", "list", "--run-id", runId]) as Array<{ id: string }>;
    expect(uiCandidates).toHaveLength(selection.length);
    expect(cliCandidates.map(item => item.id).sort()).toEqual(uiCandidates.map(item => item.id).sort());

    const [first] = uiCandidates;
    const empty = await ui(`/api/candidates/${encodeURIComponent(first!.id)}`, "PATCH", { runId, expectedUpdatedAt: first!.updatedAt });
    expect(empty).toMatchObject({ status: 400, body: { code: "VALIDATION_ERROR" } });
    const edited = await ui(`/api/candidates/${encodeURIComponent(first!.id)}`, "PATCH", {
      runId, expectedUpdatedAt: first!.updatedAt, tags: ["onboarding"], projectId: "ignored-browser-project",
    });
    expect(edited).toMatchObject({ status: 200, body: { id: first!.id, tags: ["onboarding"] } });
    const afterEdit = await cliJson(["candidates", "list", "--run-id", runId]) as Array<{ id: string; tags: string[] }>;
    expect(afterEdit.find(item => item.id === first!.id)?.tags).toEqual(["onboarding"]);

    const approved = await cliJson(["candidates", "approve-all", "--run-id", runId]) as { approved: unknown[] };
    expect(approved.approved).toHaveLength(selection.length);
    expect((await ui(`/api/candidates?runId=${encodeURIComponent(runId)}`)).body).toEqual([]);
    // Seeded candidates outside the run are untouched by run-scoped approval.
    expect(((await ui("/api/candidates")).body as unknown as Array<{ id: string }>).map(item => item.id)).toContain("bulk-candidate");

    // Retry from the terminal; the browser sees the same history and no duplicate proposals.
    const retryPlan = repositoryBootstrapPlanSchema.parse(await cliJson(["bootstrap", "plan", "--files", selection.join(",")]));
    const retried = repositoryBootstrapStatusSchema.parse(await cliJson([
      "bootstrap", "retry", "--consent-token", cliStatus.consentToken, "--selection-token", retryPlan.selectionToken, "--files", selection.join(","),
    ]));
    expect(retried).toMatchObject({ state: "completed", runId: expect.not.stringMatching(runId) });
    const history = repositoryBootstrapRunsResponseSchema.parse((await ui("/api/repository/bootstrap/runs")).body);
    expect(history.runs.map(run => run.runId)).toEqual([retried.runId, runId]);
    expect((await ui(`/api/candidates?runId=${encodeURIComponent(retried.runId!)}`)).body).toEqual([]);

    // Both surfaces refuse to cancel a run that is not active with the same validation error.
    const uiCancel = await ui("/api/repository/bootstrap/cancel", "POST", { runId });
    expect(uiCancel).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    const cliCancel = await cli(["bootstrap", "cancel", "--run-id", runId, "--output", "json"], undefined, remote).catch((error: CliFailure) => error);
    expect(cliCancel).toMatchObject({ code: 2, stdout: "" });
    expect(JSON.parse((cliCancel as CliFailure).stderr)).toMatchObject({ error: { code: "VALIDATION_ERROR", exitCode: 2 } });
  });
});
