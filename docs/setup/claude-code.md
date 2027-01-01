# OpenMembrane Local Private Setup: Claude Code

Claude Code supports MCP servers natively for retrieval and direct saves. The
optional hooks adapter captures sessions automatically without model cooperation.

This guide configures the current [Local Private mode](../deployment-modes.md#local-private).
Local Private remains the default. [GitHub Team](../deployment-modes.md#github-team)
is also current; Self-Hosted Team and Managed Team are planned. Static exports
are separate from team sync.

## Prerequisites

- Node.js >= 18
- `openmembrane` installed: `npm install -g openmembrane`

## Configuration

### Automatic session capture

```sh
npx @openmembrane/adapter-claude-code install
```

Restart Claude Code. The installer registers a `SessionEnd` command hook in
`~/.claude/settings.json` and adds marked retrieval instructions to
`~/.claude/CLAUDE.md`. `CLAUDE_CONFIG_DIR` is respected. Existing hooks and
instructions are preserved. Claude Code must support exec-form hooks
(`command` plus `args`). The adapter includes the OpenMembrane CLI dependency;
it starts the daemon when capture needs it.

For opt-in per-turn capture, run install with `--incremental` (adds `Stop`).
Running install again without this flag disables per-turn capture.
To remove the adapter and restore the original configuration:

```sh
npx @openmembrane/adapter-claude-code uninstall
```

The handler reads `transcript_path` from hook stdin, converts Claude Code JSONL
user/assistant text to a transcript, and pipes it to
`openmembrane ingest --stdin --tool claude-code --format text --session-id <id>`.
`CLAUDE_PROJECT_DIR` keeps capture anchored to the session project, with hook
`cwd` as a fallback. Stable session IDs preserve rejection decisions across
incremental snapshots. Final `Stop` text is included even if transcript writes
lag. Core redacts the complete transcript before preparing sequential bounded
requests, so secrets crossing a transport boundary remain redacted.
Extraction and privacy policy remain in the daemon; configure extraction
as for [ordinary ingestion](../../README.md#automatic-memory-capture). Ingestion
continues in a detached process after Claude exits; failures are written to
`openmembrane-capture.log` in the config directory. This does
not itself configure MCP or authorize stored-memory egress to a provider.
Keep the dependency installation/npx cache available, or rerun install if you
clear it. See the [adapter README](../../packages/adapter-claude-code/README.md)
for restoration and failure behavior.

#### Share project and storage settings with hooks

MCP server `env` values in `.mcp.json` apply only to that server; hooks do not
inherit them. If you override `OPENMEMBRANE_PROJECT_ID`, `OPENMEMBRANE_HOME`,
or `OPENMEMBRANE_STORAGE_BACKEND`, set the same values in the environment
that launches Claude Code so automatic capture and MCP retrieval use the
same project and store. Otherwise capture uses the session project directory
and its defaults, even when MCP has separate overrides.

For example, launch Claude Code with these environment variables, and use
matching values in any MCP `env` configuration:

```sh
export OPENMEMBRANE_PROJECT_ID=my-project
export OPENMEMBRANE_HOME=/absolute/path/to/project-memory
export OPENMEMBRANE_STORAGE_BACKEND=json
claude
```

In PowerShell:

```powershell
$env:OPENMEMBRANE_PROJECT_ID = "my-project"
$env:OPENMEMBRANE_HOME = "C:\path\to\project-memory"
$env:OPENMEMBRANE_STORAGE_BACKEND = "json"
claude
```

Prefer an absolute storage path when sharing an override. Keep the same
settings when using the CLI or review UI for this project.

### MCP retrieval

Add the OpenMembrane MCP server to your project-level `.mcp.json` file (recommended) or global Claude Code settings.

If upgrading an existing configuration, replace `args: ["serve"]` with
`args: ["mcp"]` (or omit arguments). `serve` now runs the HTTP daemon,
not MCP stdio. Restart Claude Code after updating the configuration.

### Project-level (`.mcp.json` in project root)

```json
{
  "mcpServers": {
    "openmembrane": {
      "command": "openmembrane",
      "args": ["mcp"],
      "env": {
        "OPENMEMBRANE_PROJECT_ID": "my-project"
      }
    }
  }
}
```

### Global (`~/.claude/settings.json`)

```json
{
  "mcpServers": {
    "openmembrane": {
      "command": "openmembrane",
      "args": ["mcp"],
      "env": {
        "OPENMEMBRANE_HOME": "/path/to/.openmembrane"
      }
    }
  }
}
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENMEMBRANE_HOME` | `.openmembrane` (in cwd) | Storage directory |
| `OPENMEMBRANE_PROJECT_ID` | basename of cwd | Default project identifier |
| `OPENMEMBRANE_STORAGE_BACKEND` | `json` | Storage backend: `json` or `sqlite` |

## Available Tools

Once configured, Claude Code can use these tools:

The first tool call auto-starts the local daemon if needed. Subsequent calls
reuse it; merely listing tools does not start it. Maintenance uses the CLI or
review UI; see [MCP migration](../mcp-migration.md).

| Tool | Description |
|------|-------------|
| `remember` | Save structured memory directly (content + type). No API key needed. |
| `get_project_rules` | Retrieve rule-type memories for the project |
| `get_relevant_context` | Ranked memory retrieval by relevance query |
| `search_memory` | Search memories by query, scope, type, or tags |
| `list_memory_candidates` | List pending candidates awaiting approval |
| `approve_memory_candidate` | Approve a pending candidate |
| `reject_memory_candidate` | Reject a pending candidate |
| `list_memory_conflicts` | List pending candidates that contradict saved memories |
| `resolve_memory_conflict` | Carry out the developer's decision on a contradiction |

## Quick Start

1. Add the `.mcp.json` config to your project root.
2. Start a Claude Code session. The MCP tools are now available.
3. Claude can call `remember` to save durable knowledge as it's discovered (no API key needed).
4. In future sessions, Claude can call `get_relevant_context` to retrieve stored project memory.
5. Run `openmembrane export --targets claude` in a terminal to generate a `CLAUDE.md` file that Claude loads automatically.

## Verify It Works

In a Claude Code session, ask:

> "Use the OpenMembrane tools to list any stored project memories."

Claude should invoke `search_memory` or `get_project_rules` and return results (or confirm no memories exist yet).

## Global Instructions (Recommended)

To ensure Claude automatically uses OpenMembrane every session, add instructions
to your global `~/.claude/CLAUDE.md` file. Create or append to it:

```
# OpenMembrane

When OpenMembrane MCP tools are available (prefixed with openmembrane_):

At session start:
- Call get_project_rules to load coding rules and constraints.
- Call get_relevant_context with a description of the current task.
- Call list_memory_candidates to check for pending candidates. Surface any
  pending candidates for approval or rejection.
- Use approve_memory_candidate or reject_memory_candidate after the
  developer decides what to retain. If a candidate contradicts a saved memory,
  show both sides from list_memory_conflicts and apply the developer's choice
  with resolve_memory_conflict.

During the session:
- When you discover durable knowledge (rules, gotchas, architecture decisions),
  call remember right away with structured content and type.
- Example: remember({ content: "Use Angular standalone components.", type: "coding_rule" })
- Also save memories at natural pauses and before ending a session.
```

This works globally across all projects without per-project configuration.

## Troubleshooting

- **"Server not found"**: Ensure `openmembrane` is on your PATH (`which openmembrane`).
- **No tools appear**: Check `.mcp.json` is in the project root and restart Claude Code.
- **Permission errors**: Ensure the storage directory is writable.
