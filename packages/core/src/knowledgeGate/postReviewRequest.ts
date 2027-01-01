import { Agent, request as httpRequest } from "node:http";
import { Readable } from "node:stream";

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
  const url = new URL(request.baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + request.path;
  const send = url.protocol === "http:" ? fetchDirectly : fetch;
  const response = await send(url, {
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

/**
 * Plain HTTP is only used for a model on this machine. Node can be configured to send `fetch` requests,
 * even those, through a proxy; an agent of its own connects directly.
 */
function fetchDirectly(
  url: URL, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const { method, headers, body, signal } = init;
    const outgoing = httpRequest(url, { method, signal, agent: new Agent() }, (message) => {
      try {
        resolve(new Response(Readable.toWeb(message) as ReadableStream<Uint8Array>, { status: message.statusCode ?? 500 }));
      } catch (error) {
        message.destroy();
        reject(error);
      }
    }).on("error", reject);
    try {
      // Not passed as options, because NODE_DEBUG=http prints those, including the key.
      for (const [name, value] of Object.entries(headers)) outgoing.setHeader(name, value);
      // Unlike `fetch`, this transport does not decompress.
      outgoing.setHeader("accept-encoding", "identity");
      outgoing.end(body);
    } catch (error) {
      // An invalid header value: the connection is already opening and would keep the process running.
      outgoing.destroy();
      reject(error);
    }
  });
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
