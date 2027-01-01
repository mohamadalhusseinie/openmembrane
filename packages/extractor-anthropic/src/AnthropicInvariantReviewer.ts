import Anthropic from "@anthropic-ai/sdk";
import type { InvariantReviewer, InvariantReviewRequest } from "@openmembrane/core";

export interface AnthropicInvariantReviewerConfig {
  apiKey: string;
  model: string;
  /** Destination of the review data. Defaults to the Anthropic API and ignores `ANTHROPIC_BASE_URL`. */
  baseUrl?: string | undefined;
}

export class AnthropicInvariantReviewer implements InvariantReviewer {
  private readonly client: Anthropic;

  constructor(private readonly config: AnthropicInvariantReviewerConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey,
      authToken: null,
      baseURL: config.baseUrl ?? "https://api.anthropic.com",
      // ANTHROPIC_LOG=debug would otherwise print the diff and the response.
      logLevel: "off",
      // The SDK can otherwise copy prompts and responses into the host's trace spans.
      openTelemetry: false,
      // Consent covers this endpoint only, not one it redirects to.
      fetchOptions: { redirect: "error" }
    });
  }

  async review(request: InvariantReviewRequest, options: { signal: AbortSignal }): Promise<string> {
    const response = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 4096,
      system: request.systemPrompt,
      messages: [{ role: "user", content: request.userPrompt }]
    }, { signal: options.signal });
    return response.content.find((block) => block.type === "text")?.text ?? "";
  }
}
