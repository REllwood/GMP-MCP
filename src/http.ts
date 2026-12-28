const maxRetryDelayMs = 30_000;
const maxErrorExplanationLength = 4_000;

export function retryDelayMs(attempt: number, retryAfter: string | null, now = Date.now()): number {
  const value = retryAfter?.trim();
  if (value && /^\d+(\.\d+)?$/.test(value)) {
    return Math.min(maxRetryDelayMs, Number(value) * 1000);
  }

  // HTTP-dates always name the month, which keeps Date.parse from accepting values like "-5".
  const retryAt = value && /[a-z]/i.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isFinite(retryAt)) {
    return Math.min(maxRetryDelayMs, Math.max(0, retryAt - now));
  }

  return Math.min(maxRetryDelayMs, 1000 * 2 ** attempt);
}

// Google puts the useful part of a failure (which field, which query term, which conversion) in the
// response body, at different depths per product, so the whole body is passed on in compact form.
export function apiErrorMessage(serviceName: string, status: number, responseBody: string): string {
  const summary = `${serviceName} API request failed with HTTP ${status}.`;
  const explanation = compactErrorBody(responseBody);
  if (!explanation) {
    return summary;
  }

  return explanation.length > maxErrorExplanationLength
    ? `${summary} Google's response: ${explanation.slice(0, maxErrorExplanationLength)}...`
    : `${summary} Google's response: ${explanation}`;
}

function compactErrorBody(responseBody: string): string {
  try {
    return JSON.stringify(JSON.parse(responseBody));
  } catch {
    return responseBody
      .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
}

export function assertPathHasNoQuery(requestPath: string): void {
  if (/[?#]/.test(requestPath)) {
    throw new Error(
      "API paths must not contain a query string or fragment. Pass query parameters in `query` instead."
    );
  }
}

export async function readResponseBytes(
  response: Response,
  maxBytes: number,
  serviceName: string
): Promise<ArrayBuffer> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const sizeBytes = Number(contentLength);
    if (Number.isFinite(sizeBytes) && sizeBytes > maxBytes) {
      throw new Error(
        `${serviceName} download content-length exceeded GMP_MAX_DOWNLOAD_BYTES (${maxBytes}).`
      );
    }
  }

  if (!response.body) {
    return new ArrayBuffer(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(
          `${serviceName} download exceeded GMP_MAX_DOWNLOAD_BYTES (${maxBytes}).`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}
