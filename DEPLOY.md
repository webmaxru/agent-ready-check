# Deploying Is AI-Native

The production target is **Azure Static Web Apps** with the API as **Azure Functions**, set up once and then deployed by GitHub Actions on every push to `main`. The one-time setup, click by click, is in [docs/PUBLISHING.md](docs/PUBLISHING.md). This page explains the architecture, the decisions and the costs.

Other ways to run it (Node, Docker, a Cloudflare-style Worker) are at the end.

## Live deployment

Deployed on 18 November 2026 to `rg-agent-ready-check` in West Europe. The live resources keep the names they were created with before the project was renamed to Is AI-Native (resource group `rg-agent-ready-check`, Static Web App `agent-ready-check`, runner `agent-ready-check-runner`, Entra app `agent-ready-check-github`); new deployments default to `is-ai-native`. To re-run setup against the live deployment, pass `--resource-group rg-agent-ready-check --name agent-ready-check` (PowerShell: `-ResourceGroup rg-agent-ready-check -Name agent-ready-check`).

- Site: https://isainative.dev, with the alias https://www.isainative.dev. The default host name https://kind-pond-004d16e03.8.azurestaticapps.net still works.
- GitHub Actions deploys the site, API and browser runner on pushes to `main`, using OIDC.
- Live verification covered browser-enabled scans, Blob Storage report persistence and shareable report pages.
- Custom domains: on 19 November 2026 the apex and `www` moved here from the repository scanner, which now serves **https://repo.isainative.dev**. The apex uses TXT validation; `www` uses CNAME validation. Both are DNS-only Cloudflare CNAMEs to the default host name. `PUBLIC_BASE_URL` and runtime `BASE_URL` are `https://isainative.dev`. See the [domain migration record](docs/PUBLISHING.md#domain-migration-isainativedev-and-repoisainativedev).

## Architecture on Azure

```
visitor / agent
      |
      v
Azure Static Web Apps (Free plan, global edge, free TLS certificates, custom domains isainative.dev and www.isainative.dev)
  |-- /assets/*  -> static files (CSS, JS, pixel font, favicon) from the Static Web Apps CDN
  |-- /api/*     -> managed Azure Function "site" (Node 22)
  `-- every other path -> rewritten to /api/__site -> the same function
                               |
                               |-- reports: Azure Blob Storage, container "reports" (30-day lifecycle rule)
                               `-- browser checks: POST /collect -> browser runner (Azure Container Apps, scales to zero)
```

- **One function serves the whole site.** Static Web Apps only routes `/api/*` to functions, so `staticwebapp.config.json` rewrites every non-asset path to `/api/__site`. The function reads the visitor's address from the `x-ms-original-url` header and hands the request to the same Hono app the Node server and the Worker use (`server/azure.mjs`). That keeps everything that makes the service agent-ready: Markdown negotiation with `Vary: Accept`, `Link` headers, `robots.txt`, `llms.txt`, the API catalog, `/.well-known/*`, `/mcp`, report pages and badges. Static Web Apps passes API response headers through unchanged ("Headers in API responses are preserved", [configuration docs](https://learn.microsoft.com/en-us/azure/static-web-apps/configuration)).
- **Code:** `server/azure-function.mjs` (registration, Azure Functions v4 Node.js model), `server/azure.mjs` (handler), `src/store/azure-blob.mjs` (reports), `scripts/build-azure.mjs` (builds `dist/azure/web` and `api/dist/index.mjs`), `scripts/swa-config.mjs` (routing), `api/` (function app manifest), `Dockerfile.runner` (browser runner image).
- **Infra:** `infra/main.bicep`, wrapped by `infra/deploy.sh` and `infra/deploy.ps1`.
- **Pipelines:** `.github/workflows/deploy-azure.yml` (push to `main`), `deploy-infra.yml` (on demand, for example to bind the domain), `npm-publish.yml` (on a GitHub release), `ci.yml` (every PR).

## Decisions

### Static Web Apps plan: Free

| | Free | Standard |
|---|---|---|
| Price | 0 | 9 USD per app per month (retail price API, West Europe, read 5 Nov 2026) |
| Managed functions (the API) | yes | yes |
| Bring your own Functions app (linked) | no | yes |
| Custom domains | 2 per app | 5 per app |
| Bandwidth | 100 GB per subscription included; over quota the site is not served | 100 GB included, then 0.20 USD per GB |
| SLA | none | yes |

Sources: [Static Web Apps plans](https://learn.microsoft.com/en-us/azure/static-web-apps/plans) and [pricing](https://azure.microsoft.com/en-us/pricing/details/app-service/static/), read 5 November 2026.

Free is enough: the API runs as **managed functions**, which every plan includes, and the two custom domains in use (the apex and `www`) are the Free plan's limit. Standard would only be needed for a linked Function App (bring your own functions), managed identity in the API, private endpoints or the SLA. The plan is one parameter (`swaSku`, or the `-Sku` / `--sku` flag, or the Deploy infra workflow input) if that changes.

Managed-function limits that shape the design ([API overview](https://learn.microsoft.com/en-us/azure/static-web-apps/apis-overview), [Functions in Static Web Apps](https://learn.microsoft.com/en-us/azure/static-web-apps/apis-functions), read 5 Nov 2026): HTTP triggers only, the `/api` prefix is fixed, and **each API request may last at most 45 seconds**. The function therefore gives each scan a 30-second network budget (`SCAN_TIMEOUT_MS`) and the browser runner the same, so a scan answers before the limit.

### API: managed functions, not a linked Function App

Managed functions cost nothing extra on the Free plan beyond Functions consumption rates, need no second resource and deploy in the same step as the site. A linked Flex Consumption app would require Standard (+9 USD/month) and a second deployment for no gain here: the API is HTTP-only and stateless.

### Storage: Blob Storage instead of D1

Reports are JSON documents of tens to hundreds of KB, read by id, plus two small pointers (newest report per host for badges, newest per URL for the 10-minute cache). Blob Storage fits that exactly, and a lifecycle rule deletes blobs 30 days after their last write, matching the 30-day retention without a cleanup job. Table Storage was the other cheap option, but its 1 MB entity limit and 64 KB property limit would force splitting large reports. Dropping persistence was rejected because shareable report links and badges are features.

The store talks to the Blob REST API directly with Shared Key signing (no SDK; tested against the Azurite emulator, including a wrong-key rejection). The connection string lives only in the Static Web App's application settings, written by Bicep from the storage account's keys; it never appears in the repository, the workflow logs or GitHub.

Rate limiting is per function instance (in memory), so with several instances the effective limit is a multiple of `RATE_LIMIT`. That is acceptable for a free checker; a shared limiter would need a store write per request.

### Analytics: PostHog in cookieless mode

`POSTHOG_KEY` (the public `phc_` project token) and `POSTHOG_HOST` turn on browser analytics, Error Tracking and logs; without them `/assets/posthog-init.js` is a no-op and the CSP stays `'self'` only. On Azure both are **GitHub repository variables** (Settings > Secrets and variables > Actions > Variables), not Static Web Apps application settings: the Deploy to Azure workflow passes them to `scripts/build-azure.mjs`, which bakes them into the function bundle, so re-run that workflow after changing them. The live site sends everything through the PostHog managed reverse proxy `https://yes.salnikov.no` (`POSTHOG_HOST`), which serves the SDK (`/static/array.js`), the remote config and ingestion from one first-party host; with PostHog's own host (for example `https://eu.i.posthog.com`) the SDK loads from the matching `-assets` host instead. The browser SDK runs with `cookieless_mode: 'always'`: no cookies, localStorage or sessionStorage. Session recording is explicitly disabled (`disable_session_recording: true`), `ui_host` is pinned to `https://eu.posthog.com` for the reverse proxy, and autocapture is click-only with element text/attributes masked, so scanned URLs never reach PostHog as autocapture text. PostHog drops these events unless **Cookieless server hash mode** is enabled in the project settings (Web analytics).

### Browser checks: a small Container App, optional

Chromium cannot run comfortably inside Functions. The three options:

| Option | Works? | Cost | Verdict |
|---|---|---|---|
| Functions on Flex Consumption with Playwright | Flex does not support custom containers, so Chromium's system libraries are not there | consumption rates | rejected |
| Functions Premium (EP1) with a custom container | yes | always on: 0.169 USD per vCPU-hour + 0.0121 USD per GiB-hour (West Europe), about 154 USD/month for EP1 (1 vCPU, 3.5 GB) | rejected on cost |
| Azure Playwright Workspaces (remote browsers) | built for running test suites against your own apps; no control over the Chromium build or the `--enable-features=WebMCPTesting` flag the WebMCP checks need | the pricing page shows "30 day free trial (first 100 test minutes)" and a per-minute rate that did not render on 5 Nov 2026; the retail price API still lists only the old Microsoft Playwright Testing meters | rejected |
| **Container App for the browser runner only** | yes: the existing `server/runner.mjs` in a slim Node 24 image with Chromium's headless shell | scales to zero; inside the monthly free grant for typical use (below) | **chosen** |

The runner is **optional** (`--no-browser-runner` / `-NoBrowserRunner`). Without it the API still runs the 104 checks that need only HTTP or DNS and reports the 9 browser-only checks as "skipped".

The image is built by GitHub Actions and pushed to GitHub Container Registry (free for public images), so no Azure Container Registry is needed (the v0.1.0 kit paid about 5 USD a month for one). The Container App pulls it anonymously, which needs the package to be public (one click, see PUBLISHING.md).

Cold start: when the runner has scaled to zero, the first browser scan waits for a replica to start and pull the image. A cold start can exceed the runner request budget or the 45-second API limit; retry the scan once the runner is warm. On 18 November 2026, a live cold-runner scan returned a browser timeout, while the immediate warm-runner retry completed successfully in about 8.6 seconds and saved a shareable report. Setting `minReplicas` to 1 removes scale-to-zero cold starts at idle rates (see the table).

## Monthly cost

Prices: [Container Apps pricing](https://azure.microsoft.com/en-us/pricing/details/container-apps/) (free grant) and [Static Web Apps pricing](https://azure.microsoft.com/en-us/pricing/details/app-service/static/), read 5 November 2026; per-unit rates from the Azure retail prices API (`prices.azure.com`), West Europe, read 5 November 2026. Usage figures marked "assumed" are estimates, not measurements on Azure.

| Item | Rate | Free each month | Estimate |
|---|---|---|---|
| Static Web Apps, Free plan | 0 | 100 GB bandwidth per subscription | 0 USD |
| Managed functions (consumption rates) | 0.000016 USD per GB-s, 0.20 USD per million executions | 400,000 GB-s and 1 million executions | 0 USD up to about 160,000 scans (assumed 256 MB for 10 s = 2.5 GB-s per scan) |
| Blob Storage, Hot LRS | 0.0196 USD per GB-month, 0.054 USD per 10,000 writes, 0.0043 USD per 10,000 reads | none | about 0.02 USD for 1,000 scans (assumed 0.5 MB per report, 3 writes per scan) |
| Browser runner, Container Apps consumption, 1 vCPU / 2 GiB | active 0.000034 USD per vCPU-s and 0.000004 USD per GiB-s | 180,000 vCPU-s, 360,000 GiB-s, 2 million requests per subscription | 0 USD up to about 1,300 browser scans that each wake the runner alone (assumed 15 s job + 120 s cooldown = 135 s); then about 0.006 USD per such scan; back-to-back scans share one wake-up |
| Runner kept warm instead (`minReplicas: 1`) | idle 0.000004 USD per vCPU-s and per GiB-s | same grant | about 31 USD/month at 1 vCPU / 2 GiB (2.63 million seconds x (0.000004 + 2 x 0.000004)), before the grant |
| GitHub Container Registry, public image | 0 | | 0 USD |
| **Total at idle or light use** | | | **about 0 USD per month (cents for storage)** |

For comparison: Standard plan +9 USD/month; Functions Premium EP1 for browser checks about 154 USD/month.

## What `infra/deploy.sh` / `infra/deploy.ps1` do

Run once from Azure Cloud Shell (Azure CLI is already installed). Both scripts take the same options:

For GitHub OIDC setup, sign in with `gh auth login` first, or supply `--oidc-subject` / `-OidcSubject` explicitly. The scripts read the repository's OIDC settings instead of assuming the legacy name-only subject. GitHub now uses immutable owner/repository IDs for newly created, renamed or transferred repositories; see [Microsoft's migration guidance](https://learn.microsoft.com/en-us/entra/workload-id/workload-identities-github-immutable-subjects). For this repository, the production subject is `repo:webmaxru@1560278/agent-ready-check@1443925145:environment:production`. Re-running setup updates the existing named credential when its subject has changed.

| bash | PowerShell | Default | Meaning |
|---|---|---|---|
| `--github-repo OWNER/REPO` | `-GitHubRepo` | (required) | the repository whose workflows may deploy |
| `--oidc-subject SUBJECT` | `-OidcSubject` | discovered with `gh` | exact subject for the production workflow; useful in Cloud Shell without a GitHub CLI login |
| `--custom-domain HOST` | `-CustomDomain` | | bind a subdomain after CNAME setup, or reuse a Ready TXT-validated domain |
| `--domain-validation-method METHOD` | `-DomainValidationMethod` | `cname-delegation` | use `dns-txt-token` for a prevalidated apex domain |
| `--resource-group` | `-ResourceGroup` | `rg-is-ai-native` | |
| `--location` | `-Location` | `westeurope` | storage and runner region |
| `--swa-location` | `-SwaLocation` | `westeurope` | Static Web App region |
| `--name` | `-Name` | `is-ai-native` | name prefix |
| `--sku Free\|Standard` | `-Sku` | `Free` | Static Web Apps plan |
| `--subscription` | `-Subscription` | current | |
| `--runner-image` | `-RunnerImage` | `ghcr.io/<owner>/is-ai-native-runner:latest` | a placeholder until the image exists |
| `--no-browser-runner` | `-NoBrowserRunner` | | skip the runner |
| `--skip-oidc` | `-SkipOidc` | | skip the Entra app and federated credential |
| `--set-github-variables` | `-SetGitHubVariables` | | write the variables with `gh` |
| `-y` | `-Yes` | | no prompt |

Steps: resolve the GitHub OIDC subject, register the resource providers, create the resource group, create the Entra app registration `<name>-github` (default `is-ai-native-github`) with a federated credential for the repository's `production` environment and Contributor on the resource group, deploy `infra/main.bicep`, check the CNAME and bind the custom domain if it is live, then print the DNS record and the GitHub variables. Safe to re-run. No secret is printed or written.

For an apex, first complete TXT ownership validation and DNS cutover using the publishing guide. For the live deployment, pass `--resource-group rg-agent-ready-check --name agent-ready-check --custom-domain isainative.dev --domain-validation-method dns-txt-token` (PowerShell: `-ResourceGroup rg-agent-ready-check -Name agent-ready-check -CustomDomain isainative.dev -DomainValidationMethod dns-txt-token`). The scripts require the Azure hostname binding to be `Ready` before deploying in this mode and preserve the custom origin in the initial deployment. Cloudflare flattens apex CNAMEs, so a literal CNAME lookup is not a valid readiness check for the apex.

The scripts bind only the main custom domain. The **Deploy infra** workflow also binds the `www.isainative.dev` alias (input `alias_domain`, Bicep parameter `aliasDomain`) with CNAME validation after checking its DNS-only CNAME. Re-running either keeps existing bindings, because deployments are incremental.

The managed function has its own committed `api/package-lock.json`. Both CI and deployment run `npm ci --prefix api --omit=dev` to install its runtime dependency reproducibly.

Checked offline on 5 November 2026: Bicep CLI 0.48.1 builds `main.bicep` with 0 warnings; `deploy.sh` passes `bash -n` and shellcheck; `deploy.ps1` parses in PowerShell 7.6.9 and is ASCII-only; both scripts ran end to end against a stand-in `az`. Live infrastructure provisioning succeeded in West Europe on 18 November 2026. That run also verified the immutable OIDC credential update and the PowerShell fix that keeps Azure CLI warnings separate from JSON output.

## The Container Apps kit from v0.1.0 is retired

v0.1.0 ran the whole app in one Azure Container App with a container registry, a file share and Log Analytics (about 5 USD/month idle). It is superseded by Static Web Apps + Functions and removed from `infra/`. It remains available at the [v0.1.0 tag](https://github.com/vibeprogrammer/agent-ready-check/tree/v0.1.0/infra) for anyone who prefers one container.

## Other ways to run it

- **Node 22+**: `npm ci && npm start` (port 8080; `BROWSER=1` for browser checks with a local Chromium, `REPORTS_DIR=./reports` to keep reports).
- **Docker**: `docker build -t is-ai-native . && docker run -p 8080:8080 is-ai-native` (Playwright base image, browser checks on). The image ignores `X-Forwarded-*` headers by default (`TRUST_PROXY=0`), so a direct `docker run` cannot be spoofed. Behind a reverse proxy that overwrites those headers, set `-e TRUST_PROXY=1` so each visitor gets their own scan and join quota (otherwise everyone shares the proxy's), and set `-e BASE_URL=https://your.host` so report and League links use the public origin. Earlier images defaulted to `TRUST_PROXY=1`; proxied deployments upgrading from them need both settings.
- **Browser runner alone**: `docker build -f Dockerfile.runner -t is-ai-native-runner .` then `docker run -p 8080:8080 -e RUNNER_TOKEN=... is-ai-native-runner`; or `RUNNER_TOKEN=... bash scripts/runner-start.sh` on any small Linux host.
- **Cloudflare-style Worker + D1**: `npm run build:worker`, then publish `dist/worker/`. Set `BROWSER_RUNNER_URL` and `RUNNER_TOKEN` to use a runner.
