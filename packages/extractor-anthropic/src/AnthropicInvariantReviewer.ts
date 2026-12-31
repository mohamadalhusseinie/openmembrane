import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type { InvariantReviewer, InvariantReviewRequest } from "@openmembrane/core";
import type { AnthropicClient } from "./AnthropicMemoryExtractor";

export interface AnthropicInvariantReviewerConfig {
  apiKey: string;
  model: string;
  /** Destination of the review data. Defaults to the Anthropic API and ignores `ANTHROPIC_BASE_URL`. */
  baseUrl?: string | undefined;
}

export class AnthropicInvariantReviewer implements InvariantReviewer {
  private readonly client: AnthropicClient;

  constructor(private readonly config: AnthropicInvariantReviewerConfig, options?: { client?: AnthropicClient | undefined }) {
    this.client = options?.client ?? (new Anthropic({
      apiKey: config.apiKey,
      authToken: null,
      baseURL: config.baseUrl ?? "https://api.anthropic.com",
      // Consent covers this endpoint only, not one it redirects to.
      fetch: ((url: string, init?: RequestInit) => fetch(url, { ...init, redirect: "error" })) as unknown as NonNullable<ClientOptions["fetch"]>
    }) as unknown as AnthropicClient);
  }

  async review(request: InvariantReviewRequest, options: { signal: AbortSignal }): Promise<string> {
    // The SDK then prints complete requests and responses, and offers no way to turn that off per client.
    if (process.env.DEBUG === "true") throw new Error("Advisory review is unavailable while DEBUG=true makes the Anthropic SDK log requests.");
    const response = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 4096,
      system: request.systemPrompt,
      messages: [{ role: "user", content: request.userPrompt }]
    }, { signal: options.signal });
    return response.content.find((block) => block.type === "text")?.text ?? "";
  }
}
