# Deployment notes

RepoCheck has no managed hosting configuration and has not been deployed publicly. The API and dashboard require an operator-managed deployment.

## Runtime configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | API TCP port. The server binds to `127.0.0.1`. |
| `GITHUB_TOKEN` | unset | Optional operator fallback for GitHub API requests when a dashboard request does not contain a user token. It is not sent to Git. |
| `REPOCHECK_TRUSTED_PROXY_IPS` | unset | Optional comma-separated list of up to 32 exact IPv4 or IPv6 proxy peer addresses. Only these TCP peers may supply a single `X-Real-IP` for per-client rate limiting. CIDR ranges and wildcards are rejected. |
| `REPOCHECK_MAX_REPOSITORY_MB` | `500` | Full-scan checked-out repository file-size limit in MiB. Valid integer settings are 1–500. Invalid values are rejected. GitHub metadata has a separate fixed 500 MiB preflight ceiling. |
| `REPOCHECK_MAX_ENTRIES` | core default `10000` | Requested scanner traversal-entry limit; clamped by core hard bounds. |
| `REPOCHECK_MAX_DEPTH` | core default `20` | Requested scanner directory-depth limit; clamped by core hard bounds. |

No token is required. Dashboard users can provide their own PAT in the optional GitHub API token setting. It is sent in an `x-repocheck-github-token` header and held in browser and API request memory only. User tokens override the operator fallback for their request. The API process `GITHUB_TOKEN` is used only when no user token is supplied. The initial repository metadata request remains anonymous and must report `private: false` before a user or operator token is used for later inventory or selective blob requests. Use a fine-grained token with read-only public repository metadata and contents access. RepoCheck sends GET requests and does not request or use write operations. GitHub rate-limit responses are surfaced with manual retry guidance and are not automatically retried.

## Build and start

From the workspace root, install and build before starting the API:

```powershell
npm.cmd ci
npm.cmd run build
$env:REPOCHECK_MAX_REPOSITORY_MB = "250"
$env:PORT = "8787"
npm.cmd run start --workspace=@repocheck/api
```

The full-scan default is 500 MiB when the variable is unset. Operators may set `REPOCHECK_MAX_REPOSITORY_MB` to any whole number from 1 through 500; values outside that range are rejected. Selective scans retain their separate 100 MiB default aggregate content limit when this variable is unset and remain capped at 250 MiB when configured.

The API start script runs `node dist/server.js` and binds to `127.0.0.1:8787` by default. Vite development uses `127.0.0.1:5173` and proxies `/api` to the API. Serve `apps/web/dist` with an operator-managed static web server and route same-origin `/api/*` requests to the API. Ensure the host Nginx configuration loads the standard MIME type map for JavaScript, CSS, and other static assets. RepoCheck does not include a production static-file server. The Nginx file linked below is an operator-configured template, not an active configuration. The API accepts up to 32 exact IPv4 or IPv6 addresses in `REPOCHECK_TRUSTED_PROXY_IPS`; CIDR ranges and wildcards are rejected. Do not use Vite's development server as the public production frontend.

## Reverse proxy and HTTPS

An example Nginx configuration is in [repocheck.nginx.conf.example](repocheck.nginx.conf.example). It is a template and has not been validated on a real server. Replace every `REPLACE_WITH_*` value, inspect it for the installed Nginx version and filesystem layout, run `nginx -t`, and reload Nginx only after host-specific checks pass. Include it from the Nginx `http` context because it declares `log_format`, zones, an upstream, and virtual hosts. Its `default_server` blocks may conflict with an existing Nginx default site; integrate the rejection behavior into the host's existing default blocks instead of enabling duplicate defaults.

The example serves `apps/web/dist`, redirects HTTP page requests to a literal configured HTTPS hostname, and routes only HTTPS `/api/*` requests to the fixed `127.0.0.1:8787` upstream. HTTP `/api/*` requests are rejected and are never proxied or redirected. It also has default HTTP and HTTPS virtual hosts that reject unknown hostnames; the HTTPS default uses `ssl_reject_handshake`, available in Nginx 1.19.4 and newer. This keeps the normal browser flow from submitting a token to the API over HTTP. A caller can still deliberately send a secret to an HTTP listener, so clients must use HTTPS for every request carrying a token. The HTTPS proxy explicitly forwards `x-repocheck-github-token` to RepoCheck, overwrites `X-Real-IP` with Nginx's `$remote_addr`, and clears `Authorization`, `Cookie`, and client-supplied forwarding headers. The access log records a URI without query arguments and never references request headers or bodies. Do not add credential headers or request bodies to access logs, debug logs, tracing, or monitoring. Configure external error monitoring to redact credentials too.

The API request body limit is 4 KiB. The example uses the same Nginx body limit and a 70-second upstream timeout, above the API's 60-second GitHub retrieval deadline. Keep connection and request limits in place. Nginx applies an additional 20 requests per minute per `$remote_addr`. The API keeps a 20 requests per minute per-client bucket and a separate 160 requests per minute process-wide aggregate cap, derived from the per-client allowance across the default eight concurrent requests. Through the example, the API accepts client identity only when the TCP peer is an exact address in `REPOCHECK_TRUSTED_PROXY_IPS`; it then requires one valid `X-Real-IP`. The aggregate cap remains a shared emergency limit and may return 429 to all clients if total service traffic reaches it. Both limiters are process-local.

The API listener is loopback-only. Keep port 8787 blocked from public interfaces by the host firewall and network policy. For this Nginx example, set `REPOCHECK_TRUSTED_PROXY_IPS=127.0.0.1` in the API process. Nginx overwrites `X-Real-IP` from the TCP peer address; the API trusts that value only on connections from the configured proxy address. When the variable is unset, the API ignores forwarded identity and limits by the actual TCP peer. Do not set this variable for the Vite development proxy, which does not provide the required `X-Real-IP` header. The example assumes Nginx and the API share a host network namespace. A separate Nginx container cannot reach an API container through an ordinary private bridge because the API binds only to its own loopback address; use a shared network namespace or another arrangement that preserves loopback-only API exposure. Do not expose the API as a public second origin. The Nginx upstream is a fixed address, so it does not route to a request-supplied destination. It does not configure CORS; keep dashboard and API same-origin.

Install a certificate and private key through the chosen hosting provider or an ACME client such as Certbot. Configure automated renewal, verify the renewal process, and reload Nginx after successful renewal. The example enables TLS 1.2 and TLS 1.3 and sends HSTS only from the HTTPS virtual host. Confirm the hostname and certificate chain before enabling HSTS. Entering a real GitHub token over plain HTTP exposes it to network observers between the browser and proxy, so do not serve the token setting over HTTP. The application does not force HTTPS; the hosting layer must redirect HTTP and serve the dashboard only on HTTPS.

The CSP in the template allows scripts and API connections only from the same origin. The dashboard currently imports DM Sans from `fonts.googleapis.com` and loads font files from `fonts.gstatic.com`, so the policy allows those style and font origins. React uses two inline style attributes for numeric score bars; `style-src-attr 'unsafe-inline'` permits those attributes without permitting inline scripts. `frame-ancestors 'none'` and `X-Frame-Options: DENY` prevent framing. If assets or fonts change, review and update the policy deliberately. Self-hosting the font would remove the external font origins.

Vite's proxy applies only in development. No production TLS terminator, Nginx instance, certificate, firewall, header redaction rule, or hosting account is configured by this repository. Configure per-client rate limiting and connection limits at the edge without raising RepoCheck's existing resource limits.

## Resource and abuse controls

The API limits JSON bodies, request/body time, concurrent scans, request rate per process, Git retrieval time, repository size, checkout tree size, scanner traversal, and text inspection. Temporary repositories are stored under the operating system temp directory and removed after handled requests. Abrupt process or host termination can interrupt cleanup. Put that directory on a capacity-limited volume with restrictive OS permissions and cleanup monitoring. See [privacy and data handling](privacy.md).

The full-scan repository-size check has two measurements. Before Git runs, the API checks GitHub's repository `size` metadata in KiB against a fixed 500 MiB preflight ceiling. This estimate may include Git history and can exceed the shallow checkout size. It is used as an early rejection ceiling and is not treated as a measured checkout size. GitHub estimates at or below 500 MiB proceed to retrieval, including when the estimate exceeds the operator's configured checkout limit. After retrieval, the API sums regular-file bytes in the checkout, including `.git` metadata, binary files, and files in generated or dependency directories that the scanner may skip. This authoritative checked-out file-size limit defaults to 500 MiB and is configurable from 1 through 500 MiB, with 500 MiB as the hard maximum. Values that are non-integer, zero, negative, non-finite, malformed, or greater than 500 are rejected with a configuration error. Examples include `REPOCHECK_MAX_REPOSITORY_MB=100`, `REPOCHECK_MAX_REPOSITORY_MB=250`, and `REPOCHECK_MAX_REPOSITORY_MB=500`. A metadata estimate below the preflight ceiling does not guarantee that measured checkout size will fit the configured limit.

When the configured full-scan limit is above 250 MiB, the API process admits at most two simultaneous full scans. This cap is process-local and releases capacity after success, failure, cancellation, and cleanup handling. It limits concurrent temporary-storage demand without changing the general API concurrency setting. It does not reserve disk space or coordinate across multiple Node.js processes. Operators should use a capacity-limited temporary volume with restrictive permissions and monitor free space. A large shallow clone can temporarily use more disk than its final measured checkout, and the post-retrieval size check cannot prevent all transient disk growth.

The full-scan GitHub metadata preflight is 500 MiB. Selective scanning retains its separate 250 MiB GitHub metadata preflight, a maximum 250 MiB included-content limit, and existing blob-count safeguards. When the environment variable is set above 250, full scans can use the higher value while selective scanning remains capped at 250 MiB. Inventory snapshot, pagination, scanner traversal, request timeout, and memory-related limits are unchanged. A 500 MiB checkout can take longer and use substantially more temporary disk space. Selective scanning remains available when full scanning is unsuitable, subject to its independent limits. RepoCheck never executes repository code.

Rate limits and concurrent-scan counts are in-memory per Node.js process. They do not coordinate across workers or replicas and are not a durable queue. A production gateway should provide global rate/concurrency limits and protection against repeated expensive scans. Consider egress restrictions and an explicit outbound policy for GitHub and the npm registry.

## Logging and monitoring

The API currently logs startup only and returns generic public errors; it does not include request bodies or secret evidence in logs. Operators should capture process health, request counts/statuses, latency, resource saturation, GitHub/registry failures, and temporary-storage usage without recording request bodies, credentials, or raw suspected-secret evidence. Add alerting and log retention controls in the hosting platform.

## Pre-launch security checklist

- [ ] Replace every `REPLACE_WITH_*` value in the Nginx example and confirm the installed Nginx version supports its directives.
- [ ] Configure the edge to reject unrecognized hostnames and confirm the HTTP redirect always uses the literal configured public hostname.
- [ ] Set `REPOCHECK_TRUSTED_PROXY_IPS` to only the API's actual Nginx TCP peer address; leave it unset for direct-access mode.
- [ ] Install a valid certificate for the public hostname and test automatic renewal and reload behavior.
- [ ] Confirm HTTP redirects to the configured HTTPS hostname and no public page serves the token form over HTTP.
- [ ] Confirm the dashboard and `/api/*` use the same origin and no wildcard CORS policy is enabled.
- [ ] Confirm `/api/*` reaches only the fixed private API upstream and port 8787 is unreachable from public networks.
- [ ] Confirm the proxy forwards `x-repocheck-github-token` only to RepoCheck and clears unrelated authorization and cookie headers.
- [ ] Confirm access logs omit headers and bodies, and monitoring, traces, and error reports redact the custom token header and authorization values.
- [ ] Confirm proxy request limits and timeouts are compatible with the API limits and do not raise them.
- [ ] Confirm HSTS is sent only after HTTPS works; verify CSP and other response headers against the built dashboard.
- [ ] Store any operator `GITHUB_TOKEN` only in the host's protected secret facility with read-only permissions. Do not put it in source control, build output, backups, or unredacted deployment logs.
- [ ] Restrict and monitor temporary storage, limit network exposure, and establish host-level rate, connection, and abuse controls.
- [ ] Run `nginx -t`, inspect rendered response headers, and test access-log redaction with synthetic credentials before launch.

## Known deployment limitations

- No built-in authentication, distributed rate limiter, queue, metrics endpoint, or health endpoint is provided.
- There is no CORS configuration; use same-origin routing.
- The API accepts only public GitHub repositories and depends on outbound access to GitHub. npm freshness checks may contact the public npm registry.
- API scan and repository limits are fixed or bounded; large repositories may be rejected or reported partial.
- Public deployment and Linux/macOS operation have not been verified in this environment.
