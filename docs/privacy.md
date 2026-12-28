# Privacy and data handling

RepoCheck has no hosted service, telemetry, analytics, or built-in report database. In local development, the dashboard sends the submitted public GitHub URL and, for a selective scan, the pinned commit and user-confirmed exclusion paths to the local API. The API keeps request data in process memory while handling the request; the application does not write repository URLs or request bodies to its own logs.

## External requests

- The API sends public repository metadata, commit, and tree requests to `api.github.com` over HTTPS. Selective scans also request included Git blobs from that host. Git clone requests go to `github.com` without a RepoCheck token.
- Dependency freshness checks can send direct npm package names to `registry.npmjs.org` to read public version metadata. They do not install packages.
- Dashboard users may enter an optional GitHub token. The browser holds it in page memory and sends it to the RepoCheck API in the `x-repocheck-github-token` header for inventory, snapshot, page, and selective scan requests. It is not placed in URLs or request bodies. The API holds it only while handling the request and uses it for that request's GitHub API calls. It is not persisted by RepoCheck, passed to Git or repository code, included in reports, or written to application logs. Refreshing or closing the page clears the dashboard value.
- If an operator sets `GITHUB_TOKEN`, the API uses it when a request has no user-supplied token. A user token takes precedence for that request and cannot change the environment token or another request's authentication context. The operator token remains in the API process environment while configured. The initial public-repository visibility request is unauthenticated. Private repositories remain rejected.
- In production, the browser-to-API token header must travel over same-origin HTTPS. Reverse proxies and hosting logs should redact `x-repocheck-github-token`. RepoCheck does not control external proxy logging.
- GitHub and npm operate their own services and logging. RepoCheck cannot control their retention. A deployment proxy or host may also record network metadata; operators should configure its logs accordingly.

## Repository contents and reports

The API downloads a bounded shallow checkout for a full scan or a temporary snapshot containing only included files for a selective scan. Temporary scan data is removed in normal completion and handled error paths. A forced process or host termination can interrupt cleanup and leave temporary data behind; deployment operators should restrict access to and monitor the temporary storage volume.

The API returns report JSON to the caller and does not persist reports. The CLI writes JSON to standard output and writes HTML only when the user supplies an output path. The dashboard keeps results in page memory and creates an HTML download when requested; it does not use browser local storage, session storage, or IndexedDB. Users control any redirected CLI output, downloaded files, browser downloads, screenshots, or copies they choose to retain.

Repository content and report evidence can contain sensitive context even though secret findings are redacted. Avoid sharing reports publicly without review. Hosting operators should keep request bodies, raw repository contents, credentials, and suspected-secret evidence out of access and diagnostic logs.
