import { argv } from "node:process";
import { parseArgs, USAGE } from "./cli/parseArgs";
import { EXIT_CODES, exitCodeForError } from "./cli/exitCodes";
import type { ExitCode } from "./cli/exitCodes";

function writeError(code: string, message: string, exitCode: ExitCode, json: boolean, diagnosticId?: string): void {
  process.stderr.write(json
    ? `${JSON.stringify({ error: { code, message, ...(diagnosticId ? { diagnosticId } : {}), exitCode } })}\n`
    : `Error [${code}]: ${message}${diagnosticId ? ` (diagnostic: ${diagnosticId})` : ""}\n`);
}

const result = parseArgs(argv);

if (!result.ok) {
  const exitCode = result.consentRequired ? EXIT_CODES.consentRequired : EXIT_CODES.invalid;
  if (result.output === "json") writeError(result.consentRequired ? "BOOTSTRAP_CONSENT_REQUIRED" : "VALIDATION_ERROR", result.error, exitCode, true);
  else if (result.consentRequired) process.stderr.write(`Error: ${result.error}\n`);
  else process.stderr.write(`Error: ${result.error}\n\n${USAGE}`);
  process.exitCode = exitCode;
} else {
  const cmd = result.value;

  try {
    switch (cmd.command) {
      case "help":
        process.stdout.write(USAGE);
        break;

      case "serve":
      case "start":
      case "stop":
      case "status": {
        const { runDaemonCommand, reportDaemonFailure } = await import("../../daemon/src/lifecycle");
        try {
          await runDaemonCommand(cmd.command);
        } catch (error) {
          await reportDaemonFailure(error);
        }
        break;
      }

      case "mcp": {
        const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
        const { createOpenMembraneContext } = await import("./context");
        const { createOpenMembraneMcpServer } = await import("./server");

        const context = createOpenMembraneContext();
        const server = createOpenMembraneMcpServer(context);
        await server.connect(new StdioServerTransport());
        break;
      }

      case "ingest": {
        const { runIngest } = await import("./cli/ingest");
        await runIngest(cmd);
        break;
      }

      case "context": {
        const { runContext } = await import("./cli/context");
        await runContext(cmd);
        break;
      }

      case "manage": {
        const { runManagement } = await import("./cli/manage");
        await runManagement(cmd);
        break;
      }

      case "team-connect": {
        const { runTeamConnect } = await import("./cli/teamConnect");
        process.exitCode = await runTeamConnect(cmd);
        break;
      }

      case "gate-feedback-summary": {
        const { runFeedbackSummary } = await import("./cli/gateFeedback");
        process.exitCode = await runFeedbackSummary(cmd);
        break;
      }
      case "gate-validate": {
        const { runGateValidate } = await import("./cli/gate");
        process.exitCode = await runGateValidate(cmd);
        break;
      }

      case "check-pr": {
        const { runCheckPr } = await import("./cli/checkPr");
        const outcome = await runCheckPr(cmd);
        if ("error" in outcome) writeError(outcome.error.code, outcome.error.message, outcome.exitCode, cmd.output === "json");
        process.exitCode = outcome.exitCode;
        break;
      }
    }
  } catch (error) {
    const { OpenMembraneClientError } = await import("@openmembrane/client");
    if (!(error instanceof OpenMembraneClientError)) throw error;
    const exitCode = exitCodeForError(error.code);
    writeError(error.code, error.message, exitCode, "output" in cmd && cmd.output === "json", error.diagnosticId);
    process.exitCode = exitCode;
  }
}
