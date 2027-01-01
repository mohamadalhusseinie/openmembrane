import { OpenMembraneClient } from "@openmembrane/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runManagement } from "../../../apps/mcp-server/src/cli/manage";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("management output", () => {
  it("prints recorded feedback without line breaks or workflow commands, and leaves memories as they are", async () => {
    const result = { paths: ["src/x\n::error::y"], reason: "##[error]z" };
    vi.spyOn(OpenMembraneClient.prototype, "call").mockResolvedValue(result as never);
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    for (const operation of ["recordKnowledgeFeedback", "withdrawKnowledgeFeedback", "listMemories"] as const) {
      await runManagement({ command: "management", operation, input: {}, output: "text" } as never);
    }
    const [recorded, withdrawn, listed] = write.mock.calls.map(([chunk]) => String(chunk));
    for (const text of [recorded, withdrawn]) {
      expect(text).toContain("src/x ::error::y");
      expect(text).not.toMatch(/^::error|##\[/m);
    }
    expect(listed).toContain("src/x\n::error::y");
  });
});
