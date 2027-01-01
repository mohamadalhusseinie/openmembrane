import { OpenMembraneClient } from "@openmembrane/client";
import type { ManagementCommand } from "./parseArgs";
import { formatResult } from "./formatters";
import { outcomeForResult } from "./exitCodes";
import { formatSafely } from "./reportText";

export async function runManagement(cmd: ManagementCommand): Promise<void> {
  const result = await new OpenMembraneClient({ requestTimeoutMs: cmd.timeoutMs ?? 30 * 60_000 }).call(cmd.operation, cmd.input);
  // Feedback comes from a file in the repository, and these commands may run in a workflow.
  const format = cmd.operation.endsWith("KnowledgeFeedback") ? formatSafely : formatResult;
  process.stdout.write(format(result, cmd.output) + "\n");
  const outcome = outcomeForResult(cmd.operation, result);
  if (outcome.notice) process.stderr.write(`Warning: ${outcome.notice}\n`);
  process.exitCode = outcome.exitCode;
}
