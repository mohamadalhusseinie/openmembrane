import type { MemoryEntry, MemoryType } from "@openmembrane/core";
import type { MemoryExportOptions } from "./types";

const usagePreamble = `## Using OpenMembrane

If OpenMembrane MCP tools are available in your environment:

- **Session start:** Call \`get_project_rules\` and \`get_relevant_context\` to load
  project memory before starting work. Call \`list_memory_candidates\` to surface
  any pending memories for the developer to approve or reject.
- **During the session:** When you discover durable knowledge (rules, gotchas,
  architecture decisions), call \`remember\` right away with structured \`content\`
  and \`type\`. Do not wait for the session to end.
- **Explicit saves:** If the user asks you to save, remember, or store specific
  information, call \`remember\` immediately with that information.
- **Candidate review:** Use \`approve_memory_candidate\` or
  \`reject_memory_candidate\` when the developer decides what to retain. If a
  candidate contradicts a saved memory, show both sides from
  \`list_memory_conflicts\` and apply the developer's choice with
  \`resolve_memory_conflict\`.

The memories below were exported from OpenMembrane for tools without MCP access.
`;

const typeLabels: Record<MemoryType, string> = {
  project_fact: "Project Facts",
  coding_rule: "Coding Rules",
  architecture_decision: "Architecture Decisions",
  known_gotcha: "Known Gotchas",
  testing_rule: "Testing Rules",
  deployment_rule: "Deployment Rules",
  security_rule: "Security Rules",
  forbidden_pattern: "Forbidden Patterns",
  domain_knowledge: "Domain Knowledge",
  session_summary: "Session Summaries"
};

const typeOrder: MemoryType[] = [
  "coding_rule",
  "architecture_decision",
  "forbidden_pattern",
  "testing_rule",
  "deployment_rule",
  "security_rule",
  "known_gotcha",
  "project_fact",
  "domain_knowledge",
  "session_summary"
];

export interface RenderMemoryDocumentOptions extends MemoryExportOptions {
  title: string;
  intro: string;
  cursorFrontmatter?: boolean;
}

export function renderMemoryDocument(
  projectId: string,
  memories: MemoryEntry[],
  options: RenderMemoryDocumentOptions
): string {
  const exportable = selectExportableMemories(memories, options);
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const lines: string[] = [];

  if (options.cursorFrontmatter) {
    lines.push("---", "description: OpenMembrane project memory", "alwaysApply: true", "---", "");
  }

  lines.push(`# ${options.title}`, "");
  lines.push(options.intro, "");
  lines.push(`Project: ${projectId}`, `Generated: ${generatedAt}`, "");

  lines.push(usagePreamble);

  if (!options.includeConfidential) {
    lines.push("> Confidential memories are excluded from this static fallback file by default.", "");
  }

  if (exportable.length === 0) {
    lines.push("No exportable OpenMembrane memory has been saved yet.", "");
    return lines.join("\n");
  }

  for (const type of typeOrder) {
    const group = exportable.filter((memory) => memory.type === type);
    if (group.length === 0) {
      continue;
    }

    lines.push(`## ${typeLabels[type]}`, "");
    for (const memory of group.sort(compareMemories)) {
      lines.push(`- [${memory.scope}] ${memory.content}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function selectExportableMemories(memories: MemoryEntry[], options: MemoryExportOptions = {}): MemoryEntry[] {
  return memories.filter((memory) => {
    if (memory.sensitivity === "confidential" && !options.includeConfidential) {
      return false;
    }
    return memory.status === "active";
  });
}

function compareMemories(left: MemoryEntry, right: MemoryEntry): number {
  return left.scope.localeCompare(right.scope) || left.content.localeCompare(right.content);
}
