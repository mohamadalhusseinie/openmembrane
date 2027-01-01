import type { InvariantReviewer } from "@openmembrane/core";

export const REVIEW_API_KEY_VARIABLE = "OPENMEMBRANE_REVIEW_API_KEY";

export const reviewProviders = ["openai", "anthropic"] as const;
export type ReviewProvider = (typeof reviewProviders)[number];

/** Present only if the user asked for model review, which sends rule text and redacted diffs to the provider. */
export interface ModelReviewOptions {
  readonly provider: ReviewProvider;
  readonly model: string;
  readonly baseUrl?: string | undefined;
  readonly includeConfidentialRules: boolean;
}

export type ReviewerFactory = (options: ModelReviewOptions) => Promise<InvariantReviewer | undefined>;

/** Returns undefined without the review key. Keys meant for memory extraction are never used for a review. */
export const createConfiguredReviewer: ReviewerFactory = async ({ provider, model, baseUrl }) => {
  const apiKey = process.env[REVIEW_API_KEY_VARIABLE]?.trim();
  if (!apiKey) return undefined;
  if (provider === "anthropic") {
    const { AnthropicInvariantReviewer } = await import("@openmembrane/extractor-anthropic");
    return new AnthropicInvariantReviewer({ apiKey, model, baseUrl });
  }
  const { LlmInvariantReviewer } = await import("@openmembrane/extractor-llm");
  return new LlmInvariantReviewer({ apiKey, model, baseUrl });
};

/** Diffs travel to this address, so plain HTTP is accepted only for a model on this machine. */
export function isReviewBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}
