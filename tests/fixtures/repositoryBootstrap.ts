import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { MemoryCandidate, MemoryExtractor, SessionInput } from "@openmembrane/core";
import { candidate } from "../unit/helpers";

const exec = promisify(execFile);

export interface BootstrapFact {
  readonly excerpt: string;
  readonly content: string;
  readonly type: MemoryCandidate["type"];
}

export interface BootstrapFixture {
  /** Files written into the Git repository, relative to the repository root. */
  readonly files: Readonly<Record<string, string>>;
  /** The OpenMembrane project directory, relative to the repository root. */
  readonly projectDir: string;
  /** Project-relative paths the user selects in the preview. */
  readonly selection: readonly string[];
  /** Project-relative paths that must never be offered for scanning. */
  readonly excluded: readonly string[];
  /** Facts the deterministic extractor proposes when it sees each excerpt. */
  readonly facts: readonly BootstrapFact[];
}

const gitignore = "node_modules/\ndist/\n";

export const smallProjectFixture: BootstrapFixture = {
  projectDir: ".",
  files: {
    ".gitignore": gitignore,
    "README.md": "# Orders service\n\nHandles order intake for the storefront.\n",
    "package.json": JSON.stringify({ name: "orders-service", private: true, type: "module" }, null, 2) + "\n",
    "src/orders.ts": "export const maxOrderQuantity = 10;\nexport function canOrder(quantity: number): boolean {\n  return quantity <= maxOrderQuantity;\n}\n",
    "src/retry.ts": "export const paymentRetryLimit = 3;\n",
    "src/flags.ts": "export const legacyCheckoutEnabled = false;\n",
    ".env": "DATABASE_PASSWORD=fixture-excluded-value\n",
  },
  selection: ["src/orders.ts", "src/retry.ts"],
  excluded: [".env", "node_modules/left-pad/index.js"],
  facts: [
    { excerpt: "export const maxOrderQuantity = 10;", content: "An order's quantity limit is 10 items.", type: "domain_knowledge" },
    { excerpt: "export const paymentRetryLimit = 3;", content: "Payment requests retry at most three times.", type: "architecture_decision" },
    { excerpt: "export const legacyCheckoutEnabled = false;", content: "The legacy checkout flow stays disabled.", type: "domain_knowledge" },
  ],
};

export const monorepoFixture: BootstrapFixture = {
  projectDir: "packages/api",
  files: {
    ".gitignore": gitignore,
    "package.json": JSON.stringify({ name: "platform", private: true, workspaces: ["packages/*"] }, null, 2) + "\n",
    "packages/api/package.json": JSON.stringify({ name: "@platform/api", private: true }, null, 2) + "\n",
    "packages/api/src/rateLimit.ts": "export const requestsPerMinute = 60;\n",
    "packages/api/src/timeouts.ts": "export const upstreamTimeoutMs = 5000;\n",
    "packages/api/src/flags.ts": "export const legacyAuthEnabled = false;\n",
    "packages/api/.env": "API_TOKEN=fixture-excluded-value\n",
    "packages/web/src/theme.ts": "export const webPrimaryColour = \"teal\";\n",
  },
  selection: ["src/rateLimit.ts", "src/timeouts.ts"],
  excluded: [".env", "node_modules/left-pad/index.js", "../web/src/theme.ts", "packages/web/src/theme.ts"],
  facts: [
    { excerpt: "export const requestsPerMinute = 60;", content: "The API allows 60 requests per minute per client.", type: "architecture_decision" },
    { excerpt: "export const upstreamTimeoutMs = 5000;", content: "Upstream API calls time out after five seconds.", type: "architecture_decision" },
    { excerpt: "export const legacyAuthEnabled = false;", content: "The legacy authentication flow stays disabled.", type: "domain_knowledge" },
    { excerpt: "export const webPrimaryColour = \"teal\";", content: "The web app's primary colour is teal.", type: "domain_knowledge" },
  ],
};

export const bootstrapFixtures = { "single-project": smallProjectFixture, monorepo: monorepoFixture } as const;
export type BootstrapFixtureName = keyof typeof bootstrapFixtures;

export interface MaterializedFixture {
  readonly repositoryRoot: string;
  readonly projectRoot: string;
  git(...args: string[]): Promise<string>;
  close(): Promise<void>;
}

/** Writes a fixture into a fresh Git repository with a deterministic commit. */
export async function materializeFixture(fixture: BootstrapFixture, root?: string): Promise<MaterializedFixture> {
  const repositoryRoot = root ?? await mkdtemp(join(tmpdir(), "om-bootstrap-e2e-"));
  await mkdir(repositoryRoot, { recursive: true });
  const git = async (...args: string[]) => (await exec("git", args, { cwd: repositoryRoot, env: {
    ...process.env, GIT_AUTHOR_DATE: "2020-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2020-01-02T03:04:05Z",
  } })).stdout.trim();
  await git("init");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.invalid");
  for (const [path, content] of Object.entries(fixture.files)) {
    const target = join(repositoryRoot, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await git("add", ".");
  await git("-c", "commit.gpgSign=false", "commit", "-m", "Fixture project");
  // Ignored dependencies exist on disk but must never be offered for scanning.
  await mkdir(join(repositoryRoot, fixture.projectDir, "node_modules", "left-pad"), { recursive: true });
  await writeFile(join(repositoryRoot, fixture.projectDir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  return {
    repositoryRoot, projectRoot: join(repositoryRoot, fixture.projectDir), git,
    close: () => rm(repositoryRoot, { recursive: true, force: true }),
  };
}

/** A provider-free extractor that proposes the fixture facts whose excerpts appear in the input. */
export function fixtureExtract(fixture: BootstrapFixture) {
  return async (input: SessionInput): Promise<MemoryCandidate[]> => {
    const text = input.transcript ?? "";
    return fixture.facts.filter(fact => text.includes(fact.excerpt)).map(fact => candidate({
      type: fact.type, content: fact.content, scope: "backend", confidence: "high", sensitivity: "internal",
      reason: "Observed in the repository fixture.", recommendedAction: "ask_user",
      source: { kind: "session", excerpt: fact.excerpt, evidenceClassification: "observed_implementation" },
    }));
  };
}

export function fixtureExtractor(fixture: BootstrapFixture): MemoryExtractor {
  return { extract: fixtureExtract(fixture) };
}
