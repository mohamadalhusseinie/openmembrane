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

export type ReviewerFactory = (options: ModelReviewOptions) => InvariantReviewer | undefined;

/** Returns undefined without the review key. Keys meant for memory extraction are never used for a review. */
export const createConfiguredReviewer: ReviewerFactory = ({ provider, model, baseUrl }) => {
  const apiKey = process.env[REVIEW_API_KEY_VARIABLE]?.trim();
  if (!apiKey) return undefined;
  const config = { apiKey, model, baseUrl };
  const load = async (): Promise<InvariantReviewer> => provider === "anthropic"
    ? new (await import("@openmembrane/extractor-anthropic")).AnthropicInvariantReviewer(config)
    : new (await import("@openmembrane/extractor-llm")).LlmInvariantReviewer(config);
  // Loading belongs to the review, so a failure there cannot prevent the deterministic verdict.
  return { review: async (request, options) => (await load()).review(request, options) };
};

/** Diffs travel to this address, so plain HTTP is accepted only for a model on this machine. */
export function isReviewBaseUrl(value: string): boolean {
  // URL parsing would silently drop or rewrite these, so the address would not be the one that was typed.
  if (/[?#\s\\\u0000-\u001f\u007f-\u009f]/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}
