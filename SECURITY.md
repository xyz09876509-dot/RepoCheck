# Security policy

## Reporting a vulnerability

Please do not report exploitable vulnerabilities in a public issue. Once this repository is hosted, use GitHub's private vulnerability reporting or contact the maintainers through a private channel listed on the repository profile. Include the affected version or commit, impact, and a minimal reproduction that does not contain real credentials.

There is no supported release channel or response-time commitment yet. Do not include private repository contents, access tokens, or live secrets in a report.

## Security scope

RepoCheck treats scanned repository contents as untrusted input and is designed not to execute repository code. Its static checks are best-effort evidence signals. They do not certify a repository, detect every vulnerability or secret, or replace a security review. Deployment operators are responsible for HTTPS, abuse controls, patching the runtime, and protecting temporary storage and logs.
