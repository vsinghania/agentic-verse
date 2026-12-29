# Security policy

## Supported versions

AgenticVerse is an early-stage engineering preview. Security fixes are best effort
and target the latest supported state of the default branch until a release
series is established. Run the supported Node.js version and the compatible
El Capitan SDK and engine documented in the [execution guide](docs/m3_execution.md).

Do not expose the development configuration to the internet. Use separate
customer tenant credentials, trusted backend callers, TLS, restricted RabbitMQ
users, a secret manager and deployment-level network/egress controls. See the
[control plane guide](docs/m1_control_plane.md) for tenant and tool credential
boundaries. Tenant API keys grant full authority within their tenant. Operator
keys grant full authority over the deployment through `/v1/admin`. Restrict that
path to operator networks where you can. See
[tenant administration](docs/tenant_administration.md).

## Reporting vulnerabilities

Use **Security → Report a vulnerability** on GitHub to submit a private
vulnerability report when available. Otherwise contact a maintainer privately
and agree on a secure reporting channel before sending details. Do not put
suspected vulnerabilities into public issues, pull requests or discussions.

Include the affected component and commit/version, prerequisites, impact, and a
minimal reproduction using an isolated test environment. Redact credentials,
tenant data, prompts, tool payloads, encryption keys and internal endpoints
from all attachments. Coordinate disclosure with the maintainer so users have
an opportunity to update.
