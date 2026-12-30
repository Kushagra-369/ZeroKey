const rawApiUrl = (import.meta.env.VITE_API_URL || "").trim().replace(/\/+$/, "");

// Never fall back to localhost in production builds.
export const API_BASE = rawApiUrl || (import.meta.env.DEV ? "http://localhost:5000/api" : "");

export function isValidQrApiUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      host === "0.0.0.0"
    ) {
      return false;
    }
    const parts = host.split(".").map(Number);
    const isIpv4 =
      parts.length === 4 &&
      parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
    const isLoopbackOrPrivate =
      isIpv4 &&
      (parts[0] === 127 ||
        parts[0] === 0 ||
        parts[0] === 10 ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && parts[1] === 168) ||
        (parts[0] === 169 && parts[1] === 254));

    if (parsed.protocol === "https:") {
      return !isLoopbackOrPrivate;
    }
    if (import.meta.env.PROD || parsed.protocol !== "http:") {
      return false;
    }
    return (
      isIpv4 &&
      (parts[0] === 10 ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && parts[1] === 168))
    );
  } catch {
    return false;
  }
}

export function base64url(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = "";
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function randomNonce(byteLen = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLen));
  return base64url(bytes.buffer as ArrayBuffer);
}

export type RequestOptions = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  bearerToken?: string;
  flowToken?: string;
  signal?: AbortSignal;
};

export async function apiRequest<T = any>(
  path: string,
  options: RequestOptions = {}
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }
  if (options.bearerToken) {
    headers["Authorization"] = `Bearer ${options.bearerToken}`;
  }
  if (options.flowToken) {
    headers["X-Flow-Token"] = options.flowToken;
  }

  if (!API_BASE) {
    throw new Error("VITE_API_URL is not configured.");
  }

  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers,
    body:
      options.body === undefined
        ? undefined
        : options.body instanceof FormData
          ? options.body
          : JSON.stringify(options.body),
    signal: options.signal,
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok || result?.success === false) {
    throw new Error(result?.message || `Request failed (${response.status})`);
  }
  return result as T;
}
