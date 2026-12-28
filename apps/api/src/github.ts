import { PublicApiError } from "./errors.js";

const MAX_ERROR_BODY_BYTES = 8 * 1024;

export interface GitHubRequestAuth {
  token: string;
  source: "user";
}

function configuredToken(): string | undefined {
  const token = process.env.GITHUB_TOKEN;
  if (token === undefined || token === "") return undefined;
  if (token.length > 512 || token !== token.trim() || /[\u0000-\u0020\u007f]/.test(token)) {
    throw new PublicApiError(503, "GITHUB_TOKEN is configured with an invalid format. Remove whitespace and control characters, then try again.");
  }
  return token;
}

export function isGitHubTokenConfigured(): boolean {
  return process.env.GITHUB_TOKEN !== undefined && process.env.GITHUB_TOKEN !== "";
}

export function githubApiHeaders(input?: HeadersInit, authenticate = true, requestAuth?: GitHubRequestAuth): Headers {
  const headers = new Headers(input);
  headers.set("accept", headers.get("accept") ?? "application/vnd.github+json");
  headers.set("user-agent", headers.get("user-agent") ?? "RepoCheck/0.1");
  const token = authenticate ? requestAuth?.token ?? configuredToken() : undefined;
  if (token) headers.set("authorization", `Bearer ${token}`);
  else headers.delete("authorization");
  return headers;
}

export async function githubApiFetch(input: string | URL | Request, init: RequestInit = {}, fetcher: typeof fetch = fetch, authenticate = true, requestAuth?: GitHubRequestAuth): Promise<Response> {
  let url: URL;
  try { url = new URL(input instanceof Request ? input.url : input); }
  catch { throw new PublicApiError(500, "RepoCheck could not construct a GitHub API request safely."); }
  if (url.protocol !== "https:" || url.hostname !== "api.github.com" || url.port || url.username || url.password) {
    throw new PublicApiError(500, "RepoCheck GitHub API requests must use the official HTTPS API host.");
  }
  return fetcher(input, { ...init, headers: githubApiHeaders(init.headers, authenticate, requestAuth), redirect: "error" });
}

function retryAfterSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1, Math.ceil(seconds));
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(1, Math.ceil((timestamp - Date.now()) / 1000)) : undefined;
}

function primaryRetrySeconds(response: Response): number | undefined {
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return undefined;
  return Math.max(1, Math.ceil(reset - Date.now() / 1000));
}

async function boundedErrorMessage(response: Response): Promise<string> {
  try {
    const body = response.clone().body;
    if (!body) return "";
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_ERROR_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return "";
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    const message = (parsed as Record<string, unknown>).message;
    return typeof message === "string" ? message.toLowerCase().slice(0, 1000) : "";
  } catch { return ""; }
}

export async function githubResponseError(response: Response, authenticated = true, requestAuth?: GitHubRequestAuth): Promise<PublicApiError> {
  if (response.status === 401) {
    return new PublicApiError(401, authenticated && (requestAuth !== undefined || isGitHubTokenConfigured())
      ? requestAuth
        ? "GitHub rejected the supplied token. It may be invalid or expired. Clear it or enter a valid token, then retry."
        : "GitHub rejected the configured token. It may be invalid or expired; update GITHUB_TOKEN and retry."
      : "GitHub rejected the unauthenticated API request.");
  }

  const retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
  if (response.headers.get("x-ratelimit-remaining") === "0") {
    const resetIn = primaryRetrySeconds(response);
    const retry = retryAfter !== undefined && resetIn !== undefined ? Math.max(retryAfter, resetIn) : retryAfter ?? resetIn;
    return new PublicApiError(503, `GitHub's primary API rate limit was reached.${retry ? ` Retry in about ${retry} second(s).` : " Retry after the reset time shown by GitHub."}`);
  }

  if (response.status === 429 || retryAfter !== undefined) {
    return new PublicApiError(503, `GitHub's secondary API rate limit was reached.${retryAfter ? ` Retry in about ${retryAfter} second(s).` : " Wait before retrying manually."} RepoCheck will not retry automatically.`);
  }

  const message = response.status === 403 ? await boundedErrorMessage(response) : "";
  if (response.status === 403 && /secondary rate limit|abuse detection|rate limit exceeded/i.test(message)) {
    return new PublicApiError(503, "GitHub's secondary API rate limit was reached. Wait before retrying manually. RepoCheck will not retry automatically.");
  }
  if (response.status === 403 && authenticated && (requestAuth !== undefined || isGitHubTokenConfigured())) {
    return new PublicApiError(403, requestAuth
      ? "GitHub denied this request. Check that the supplied token can read public repository metadata and contents. Write access is not required."
      : "GitHub denied this API request. Check that GITHUB_TOKEN has read-only access to public repository metadata and contents; write access is not required.");
  }
  if (response.status === 403) return new PublicApiError(502, "GitHub denied access to this public repository API request.");
  return new PublicApiError(502, "GitHub could not provide the requested public repository data.");
}
