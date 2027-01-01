import { postReviewRequest } from "@openmembrane/core";
import type { InvariantReviewer, InvariantReviewRequest } from "@openmembrane/core";

export interface AnthropicInvariantReviewerConfig {
  apiKey: string;
  model: string;
  /** Destination of the review data. Defaults to the Anthropic API; the SDK's environment variables are not used. */
  baseUrl?: string | undefined;
}

export class AnthropicInvariantReviewer implements InvariantReviewer {
  constructor(private readonly config: AnthropicInvariantReviewerConfig) {}

  async review(request: InvariantReviewRequest, options: { signal: AbortSignal }): Promise<string> {
    const response = await postReviewRequest({
      baseUrl: this.config.baseUrl ?? "https://api.anthropic.com",
      path: "/v1/messages",
      headers: { "x-api-key": this.config.apiKey, "anthropic-version": "2023-06-01" },
      body: {
        model: this.config.model,
        max_tokens: 4096,
        system: request.systemPrompt,
        messages: [{ role: "user", content: request.userPrompt }]
      },
      signal: options.signal
    }) as { content?: { type: string; text?: string }[] } | null;
    return response?.content?.find((block) => block.type === "text")?.text ?? "";
  }
}
