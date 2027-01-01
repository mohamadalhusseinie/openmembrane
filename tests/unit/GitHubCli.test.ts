import { describe, expect, it } from "vitest";
import { GitHubCli, type Command } from "../../packages/service/src/collaboration/GitHubCli";

/**
 * Subset of the fields each `gh` command accepts, checked against gh 2.103.3. `gh` rejects the whole
 * command for one unknown field, which mocked responses cannot reveal. Before adding a field here,
 * confirm that `gh <command> --json <field>` accepts it.
 */
const supportedFields: Record<string, readonly string[]> = {
  "pr view": ["number", "url", "state", "mergedAt", "mergeCommit", "closedAt", "reviewDecision", "mergeable"],
  "pr list": ["number", "url", "body"],
  "repo view": ["nameWithOwner", "isPrivate", "isArchived", "isEmpty", "viewerPermission", "defaultBranchRef", "url"],
};

describe("GitHubCli", () => {
  it("requests only JSON fields that gh supports", async () => {
    const commands: Command[] = [];
    const cli = new GitHubCli({
      run: async (command) => {
        commands.push(command);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await cli.repositoryView("team/memory");
    await cli.repositoryAccessView("team/memory");
    await cli.inspectPullRequest("team/memory", "1");
    await cli.listPullRequests("team/memory", "branch", "all");

    for (const { args } of commands) {
      const fields = args[args.indexOf("--json") + 1]?.split(",") ?? [];
      expect(supportedFields[args.slice(0, 2).join(" ")]).toEqual(expect.arrayContaining(fields));
    }
    expect(commands).toHaveLength(4);
  });
});
