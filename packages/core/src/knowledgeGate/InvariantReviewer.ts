export interface InvariantReviewRequest {
  /** Fixed instructions; contains no project data. */
  systemPrompt: string;
  /** JSON-encoded, redacted rule and diff data: the only project data a reviewer may send. */
  userPrompt: string;
}

/**
 * Provider boundary for advisory review. Implementations send the request unchanged, return the raw
 * response text, honor the abort signal, and must not log or persist either side.
 */
export interface InvariantReviewer {
  review(request: InvariantReviewRequest, options: { signal: AbortSignal }): Promise<string>;
}

/** Offline reviewer for tests: answers from a function or fixed text and never uses the network. */
export class MockInvariantReviewer implements InvariantReviewer {
  readonly requests: InvariantReviewRequest[] = [];

  constructor(private readonly respond: string | ((request: InvariantReviewRequest) => string | Promise<string>)) {}

  async review(request: InvariantReviewRequest): Promise<string> {
    this.requests.push(request);
    return typeof this.respond === "string" ? this.respond : this.respond(request);
  }
}
