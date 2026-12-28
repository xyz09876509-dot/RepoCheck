import { afterEach, describe, expect, it, vi } from "vitest";
import { githubApiFetch, githubApiHeaders, githubResponseError } from "../src/github.js";
import { PublicApiError } from "../src/service.js";

const previousToken = process.env.GITHUB_TOKEN;
afterEach(() => {
  if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = previousToken;
  vi.restoreAllMocks();
});

describe("secure GitHub API authentication", () => {
  it("keeps existing API calls unauthenticated when GITHUB_TOKEN is unset", async () => {
    delete process.env.GITHUB_TOKEN;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return new Response("ok");
    }) as unknown as typeof fetch;
    await githubApiFetch("https://api.github.com/repos/octo/demo", {}, fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("adds the token only to the official HTTPS GitHub API host", async () => {
    process.env.GITHUB_TOKEN = "github_pat_audit-token-1234567890";
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${process.env.GITHUB_TOKEN}`);
      return new Response("ok");
    }) as unknown as typeof fetch;
    await githubApiFetch("https://api.github.com/repos/octo/demo", {}, fetcher);
    await expect(githubApiFetch("https://example.com/api", {}, fetcher)).rejects.toMatchObject({ status: 500 });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it("uses an explicit per-request user token instead of the environment fallback", async () => {
    const operatorToken = `github_pat_${"o".repeat(40)}`;
    const userToken = `github_pat_${"u".repeat(40)}`;
    process.env.GITHUB_TOKEN = operatorToken;
    const seen: string[] = [];
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response("ok");
    }) as unknown as typeof fetch;
    await githubApiFetch("https://api.github.com/repos/octo/demo", {}, fetcher, true, { token: userToken, source: "user" });
    await githubApiFetch("https://api.github.com/repos/octo/demo", {}, fetcher);
    expect(seen).toEqual([`Bearer ${userToken}`, `Bearer ${operatorToken}`]);
  });
  it("describes an invalid user token without echoing token values or environment fallback details", async () => {
    const token = `github_pat_${"u".repeat(40)}`;
    const error = await githubResponseError(new Response(JSON.stringify({ message: `Bad credentials ${token}` }), { status: 401 }), true, { token, source: "user" });
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/supplied token.*invalid or expired/i);
    expect(error.message).not.toContain(token);
    expect(error.message).not.toContain("GITHUB_TOKEN");
  });

  it("rejects redirects so an authorization header cannot be forwarded to another host", async () => {
    process.env.GITHUB_TOKEN = "github_pat_redirect-test-1234567890";
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${process.env.GITHUB_TOKEN}`);
      return new Response(null, { status: 302, headers: { location: "https://attacker.example/collect" } });
    }) as unknown as typeof fetch;
    const response = await githubApiFetch("https://api.github.com/repos/octo/demo", {}, fetcher);
    expect(response.status).toBe(302);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("allows an explicitly unauthenticated public-visibility request even when a token is configured", async () => {
    process.env.GITHUB_TOKEN = "github_pat_audit-token-1234567890";
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return new Response("ok");
    }) as unknown as typeof fetch;
    await githubApiFetch("https://api.github.com/repos/octo/demo", {}, fetcher, false);
    expect(githubApiHeaders(undefined, false).has("authorization")).toBe(false);
  });

  it("rejects malformed token environment values without returning the value", async () => {
    process.env.GITHUB_TOKEN = "  secret-token-value  ";
    const result = await githubApiFetch("https://api.github.com/repos/octo/demo").catch(error => error);
    expect(result).toBeInstanceOf(PublicApiError);
    expect(result.message).toContain("GITHUB_TOKEN");
    expect(result.message).not.toContain("secret-token-value");
  });

  it.each(["invalid", "expired"]) ("returns a clear %s token error without echoing token data", async _kind => {
    process.env.GITHUB_TOKEN = "github_pat_hidden-value-1234567890";
    const token = process.env.GITHUB_TOKEN;
    const error = await githubResponseError(new Response(JSON.stringify({ message: `Bad credentials: ${token}` }), { status: 401 }));
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/invalid or expired/i);
    expect(error.message).not.toContain(token);
  });

  it("distinguishes primary rate limits and uses reset headers for retry guidance", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 75;
    const error = await githubResponseError(new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } }));
    expect(error.status).toBe(503);
    expect(error.message).toContain("primary API rate limit");
    expect(error.message).toMatch(/Retry in about 7\d second/);
  });

  it("does not suggest retrying before either primary reset or Retry-After", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 25;
    const error = await githubResponseError(new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset), "retry-after": "90" } }));
    expect(error.message).toContain("Retry in about 90 second(s)");
  });

  it("distinguishes secondary limits and never retries automatically", async () => {
    const error = await githubResponseError(new Response("{}", { status: 403, headers: { "retry-after": "90" } }));
    expect(error.status).toBe(503);
    expect(error.message).toContain("secondary API rate limit");
    expect(error.message).toContain("Retry in about 90 second(s)");
    expect(error.message).toContain("will not retry automatically");
  });

  it("recognizes secondary rate limits from a bounded GitHub error body when headers are absent", async () => {
    const error = await githubResponseError(new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), { status: 403 }));
    expect(error.status).toBe(503);
    expect(error.message).toContain("secondary API rate limit");
  });

  it("explains insufficient token read permissions without exposing GitHub response text", async () => {
    process.env.GITHUB_TOKEN = "github_pat_hidden-value-1234567890";
    const error = await githubResponseError(new Response(JSON.stringify({ message: "Resource not accessible by integration github_pat_hidden-value-1234567890" }), { status: 403 }));
    expect(error.status).toBe(403);
    expect(error.message).toContain("read-only access");
    expect(error.message).not.toContain("hidden-value");
    expect(error.message).not.toContain("Resource not accessible");
  });

  it("does not log GitHub error bodies or token values", async () => {
    process.env.GITHUB_TOKEN = "github_pat_hidden-value-1234567890";
    const log = vi.spyOn(console, "log");
    const error = await githubResponseError(new Response(JSON.stringify({ message: `Bad credentials: ${process.env.GITHUB_TOKEN}` }), { status: 401 }));
    expect(error.message).not.toContain("hidden-value");
    expect(log).not.toHaveBeenCalled();
  });

  it("passes cancellation through to the request and performs no retry", async () => {
    process.env.GITHUB_TOKEN = "github_pat_audit-token-1234567890";
    const controller = new AbortController();
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;
    await expect(githubApiFetch("https://api.github.com/repos/octo/demo", { signal: controller.signal }, fetcher)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
