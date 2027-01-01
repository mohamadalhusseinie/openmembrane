import { postReviewRequest } from "@openmembrane/core";
import type { InvariantReviewer, InvariantReviewRequest } from "@openmembrane/core";

export interface LlmInvariantReviewerConfig {
  apiKey: string;
  model: string;
  /** Destination of the review data. Defaults to the OpenAI API; the SDK's environment variables are not used. */
  baseUrl?: string | undefined;
  /** Disable for compatible endpoints without JSON mode. */
  jsonMode?: boolean | undefined;
}

export class LlmInvariantReviewer implements InvariantReviewer {
  constructor(private readonly config: LlmInvariantReviewerConfig) {}

  async review(request: InvariantReviewRequest, options: { signal: AbortSignal }): Promise<string> {
    const response = await postReviewRequest({
      baseUrl: this.config.baseUrl ?? "https://api.openai.com/v1",
      path: "/chat/completions",
      headers: { authorization: `Bearer ${this.config.apiKey}` },
      body: {
        model: this.config.model,
        messages: [
          { role: "system", content: request.systemPrompt },
          { role: "user", content: request.userPrompt }
        ],
        ...(this.config.jsonMode === false ? {} : { response_format: { type: "json_object" } })
      },
      signal: options.signal
    }) as { choices?: { message?: { content?: string | null } }[] } | null;
    return response?.choices?.[0]?.message?.content ?? "";
  }
}
