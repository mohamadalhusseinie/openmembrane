import { readdir, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type {
  CollaborationCheckpoint,
  CollaborationEvent,
  CollaborationProjectConfig,
  CollaborationStore,
  CollaborationProposal,
} from "@openmembrane/core";
import { pathSegment, unsafeIdentifier } from "./pathSegment";
import { readJsonArray, readJsonObject, writeJsonArray, writeJsonObject } from "./jsonFile";

export class JsonCollaborationStore implements CollaborationStore {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = join(baseDir, "collaboration");
  }

  // Project IDs may contain "/" (for example "org/repo"), so they are checked for containment rather than syntax.
  private path(kind: string, ...segments: string[]): string {
    const directory = resolve(this.baseDir, kind);
    const path = resolve(directory, ...segments.map((segment) => `./${segment}`));
    if (!path.startsWith(`${directory}${sep}`)) throw unsafeIdentifier();
    return path;
  }

  async getProjectConfig(projectId: string): Promise<CollaborationProjectConfig | undefined> {
    return readJsonObject<CollaborationProjectConfig>(this.path("projects", `${projectId}.json`));
  }

  async saveProjectConfig(config: CollaborationProjectConfig): Promise<CollaborationProjectConfig> {
    const persistedConfig: CollaborationProjectConfig = {
      projectId: config.projectId,
      mode: config.mode,
      repository: {
        host: config.repository.host,
        owner: config.repository.owner,
        name: config.repository.name,
        defaultBranch: config.repository.defaultBranch,
      },
      checkoutPath: config.checkoutPath,
      ...(config.repositoryInitialized === undefined ? {} : { repositoryInitialized: config.repositoryInitialized }),
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    };
    await writeJsonObject(this.path("projects", `${config.projectId}.json`), persistedConfig);
    return config;
  }

  async getProposal(projectId: string, memoryId: string): Promise<CollaborationProposal | undefined> {
    return readJsonObject<CollaborationProposal>(this.path("proposals", projectId, `${pathSegment(memoryId)}.json`));
  }

  async listProposals(projectId: string): Promise<CollaborationProposal[]> {
    const proposalDir = this.path("proposals", projectId);
    let fileNames: string[];
    try {
      fileNames = await readdir(proposalDir);
    } catch (error) {
      if (isNotFoundError(error)) return [];
      throw error;
    }

    const proposals = await Promise.all(
      fileNames
        .filter((fileName) => fileName.endsWith(".json"))
        .sort()
        .map((fileName) => readJsonObject<CollaborationProposal>(join(proposalDir, fileName))),
    );
    return proposals.filter((proposal): proposal is CollaborationProposal => proposal !== undefined);
  }

  async saveProposal(proposal: CollaborationProposal): Promise<CollaborationProposal> {
    await writeJsonObject(this.path("proposals", proposal.projectId, `${pathSegment(proposal.memory.id)}.json`), proposal);
    return proposal;
  }

  async listEvents(projectId: string): Promise<CollaborationEvent[]> {
    return readJsonArray<CollaborationEvent>(this.path("events", `${projectId}.json`));
  }

  async appendEvent(event: CollaborationEvent): Promise<void> {
    const events = await this.listEvents(event.projectId);
    await writeJsonArray(this.path("events", `${event.projectId}.json`), [...events, event]);
  }

  async getCheckpoint(projectId: string): Promise<CollaborationCheckpoint | undefined> {
    return readJsonObject<CollaborationCheckpoint>(this.path("checkpoints", `${projectId}.json`));
  }

  async saveCheckpoint(checkpoint: CollaborationCheckpoint): Promise<CollaborationCheckpoint> {
    await writeJsonObject(this.path("checkpoints", `${checkpoint.projectId}.json`), checkpoint);
    return checkpoint;
  }

  async deleteCheckpoint(projectId: string): Promise<void> {
    await rm(this.path("checkpoints", `${projectId}.json`), { force: true });
  }
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
