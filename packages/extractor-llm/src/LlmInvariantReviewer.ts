import OpenAI from "openai";
import type { InvariantReviewer, InvariantReviewRequest } from "@openmembrane/core";

export interface LlmInvariantReviewerConfig {
  apiKey: string;
  model: string;
  /** Destination of the review data. Defaults to the OpenAI API and ignores `OPENAI_BASE_URL`. */
  baseUrl?: string | undefined;
  /** Disable for compatible endpoints without JSON mode. */
  jsonMode?: boolean | undefined;
}

export class LlmInvariantReviewer implements InvariantReviewer {
  private readonly client: OpenAI;

  constructor(private readonly config: LlmInvariantReviewerConfig, options?: { client?: OpenAI | undefined }) {
    this.client = options?.client ?? new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl ?? "https://api.openai.com/v1",
      // OPENAI_LOG=debug would otherwise print the diff and the response.
      logLevel: "off",
      // Consent covers this endpoint only, not one it redirects to.
      fetchOptions: { redirect: "error" }
    });
  }

  async review(request: InvariantReviewRequest, options: { signal: AbortSignal }): Promise<string> {
    const response = await this.client.chat.completions.create({
      model: this.config.model,
      messages: [
        { role: "system", content: request.systemPrompt },
        { role: "user", content: request.userPrompt }
      ],
      ...(this.config.jsonMode === false ? {} : { response_format: { type: "json_object" as const } })
    }, { signal: options.signal });
    return response.choices[0]?.message?.content ?? "";
  }
}
