import { describe, expect, it } from "vitest";
import { exitCodeForError, outcomeForResult } from "../../../apps/mcp-server/src/cli/exitCodes";

describe("CLI exit codes", () => {
  it("maps error codes to the documented exit-code classes", () => {
    expect(exitCodeForError("VALIDATION_ERROR")).toBe(2);
    expect(exitCodeForError("SECRET_CANDIDATE")).toBe(2);
    expect(exitCodeForError("BOOTSTRAP_CONSENT_REQUIRED")).toBe(3);
    expect(exitCodeForError("BOOTSTRAP_PREREQUISITE")).toBe(4);
    expect(exitCodeForError("E_DAEMON_NOT_RUNNING")).toBe(4);
    expect(exitCodeForError("STORAGE_WRITE_FAILED")).toBe(1);
    expect(exitCodeForError("E_REQUEST_TIMEOUT")).toBe(1);
  });

  it("reports partial and cancelled outcomes without treating them as success", () => {
    expect(outcomeForResult("decideRepositoryBootstrap", { state: "completed" })).toEqual({ exitCode: 0 });
    expect(outcomeForResult("decideRepositoryBootstrap", { state: "completed", skippedFiles: 0 })).toEqual({ exitCode: 0 });
    expect(outcomeForResult("decideRepositoryBootstrap", { state: "completed", skippedFiles: 2 })).toMatchObject({ exitCode: 5, notice: expect.stringContaining("skipped 2") });
    expect(outcomeForResult("decideRepositoryBootstrap", { state: "failed" })).toMatchObject({ exitCode: 5, notice: expect.stringContaining("partial") });
    expect(outcomeForResult("decideRepositoryBootstrap", { state: "cancelled" })).toMatchObject({ exitCode: 6 });
    expect(outcomeForResult("approveAllCandidates", { approved: [], skipped: [{ candidateId: "x", reason: "secret" }] })).toMatchObject({ exitCode: 5 });
    expect(outcomeForResult("approveAllCandidates", { approved: [], skipped: [] })).toEqual({ exitCode: 0 });
    expect(outcomeForResult("getRepositoryBootstrapStatus", { state: "failed" })).toEqual({ exitCode: 0 });
  });
});
