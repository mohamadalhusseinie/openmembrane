const maxResponseBytes = 1_000_000;
const maxErrorMessageLength = 2_000;

/**
 * Sends one review request and returns the parsed JSON response. Plain `fetch` instead of a provider
 * SDK, because SDKs also take headers, credentials, endpoints, logging and tracing from the environment,
 * which the user did not choose for reviews. Consent covers one endpoint, so redirects are refused.
 */
export async function postReviewRequest(
  request: { baseUrl: string; path: string; headers: Record<string, string>; body: unknown; signal: AbortSignal }
): Promise<unknown> {
  const response = await fetch(request.baseUrl.replace(/\/+$/, "") + request.path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...request.headers },
    body: JSON.stringify(request.body),
    redirect: "error",
    signal: request.signal
  });
  const text = await readLimited(response);
  if (!response.ok) {
    // The message only helps to classify the failure; it is never reported.
    throw Object.assign(new Error(text.slice(0, maxErrorMessageLength)), { status: response.status });
  }
  return JSON.parse(text) as unknown;
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > maxResponseBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("The review response is too large.");
    }
    text += decoder.decode(value, { stream: true });
  }
}
