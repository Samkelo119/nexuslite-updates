# Nexus Lite panel website and API

This directory is the deployable React/Vite panel plus its Express API, TypeScript sources, and additive MySQL migrations. The API handles the Owner/Admin website and the VPN client's shared panel operations. Use this directory as the project root on Vercel. Render and Railway use the repository-root Dockerfile, which builds this subproject; Render's Blueprint is also at the repository root.

## Keep the VPN app connected

The existing VPN app and live panel continue to use the shared API at `https://vpncontrol-rvkz5jef.manus.space`. This repository is a source mirror. A deployment to Vercel, Render, or Railway creates a separate service; pushing this code does not change the live Manus service, the app's configured API URL, or its data. Keep the existing Manus API running to preserve current app connectivity. Do not point the app at a new host or switch production traffic without a separate, tested app/API cutover and release.

For an alternate service to share production panel data, it must use the same compatible MySQL database and matching Manus OAuth configuration. A different database creates a separate set of users, devices, customers, and usage records. The app still will not call that alternate service unless its API base is deliberately changed and the corresponding app update is released.

## Required configuration

Set these server-side environment variables in the hosting provider; do not add real values to Git:

- `DATABASE_URL`: persistent MySQL connection URL. The server parses `mysql://USER:PASSWORD@HOST:3306/DATABASE`; append `?ssl=true` when the database requires TLS. The database must be reachable from the service and should be backed up.
- `MANUS_PROJECT_ID`, `MANUS_OAUTH_PORTAL_URL`, and `MANUS_OAUTH_API_URL`: exact values from the configured Manus OAuth integration.
- `VPN_ADMIN_EMAILS`: protected value; the first entry must be the bootstrap Owner's exact OAuth email in lowercase. Do not use a public or throwaway address. Other access is managed by Owner invitations.
- `NEXUS_OWNER_BOOTSTRAP_PASSWORD`: a long, unique secret used by the Owner bootstrap flow.
- `NEXUS_SERVER_CONFIG_KEY`: a stable secret used to encrypt saved server configurations. Back it up; changing it makes previously encrypted configs unreadable.
- `NODE_ENV=production` for a production service.

The server must be reachable over HTTPS. After assigning a public hostname, configure the OAuth application to allow that hostname and its callback URL, `https://<your-host>/api/auth/callback`. Repeat for any separate preview/staging host as appropriate. The callback origin is derived from the incoming request; HTTPS proxy headers are trusted.

For local development, copy `.env.example` to `.env`, replace the placeholders with valid values, then run `pnpm install` and `pnpm dev`. Never commit `.env`.

## Deploy the website on Netlify

Import `Samkelo119/nexuslite-updates` and leave the Netlify base/build/publish settings to the repository-root `netlify.toml`. It builds this directory with `pnpm build` and publishes the generated website from `dist/client`; do not set the repository root as the publish directory. The `/api/*` Netlify Edge Function, stored in this base directory's default `netlify/edge-functions` folder, proxies panel requests to the existing shared Nexus API at `https://vpncontrol-rvkz5jef.manus.space`. It validates browser origins against the Netlify site before forwarding state-changing requests, then uses the API's own origin for its same-origin middleware; browser session cookies pass through, and API responses are non-cacheable. The final rewrite serves `index.html` for website routes. This keeps the Netlify-hosted website connected to the API used by the VPN app. Netlify serves the static website here; it does not host this repository's Express API or database. Do not change the app's API host or move production traffic as part of a Netlify deploy.

## Deploy with Vercel

1. Import `Samkelo119/nexuslite-updates` and set **Root Directory** to `panel-website`.
2. Keep the committed `vercel.json` build and function settings. The Express app is exported for Vercel; the `VERCEL` runtime does not start a listener or run startup migrations. `dist/client/**` is included with the function for the Express static-file handler.
3. Add the required environment variables above for the **Production** environment. Set up a distinct staging database and appropriate OAuth callback for Preview deployments; do not use a production database for preview builds.
4. The configured build command runs `pnpm db:migrate` only for a Production build, then runs `pnpm build`. Ensure Production build-time variables can reach the MySQL database. Preview builds skip migrations.
5. Configure the OAuth redirect/callback URL for the Vercel hostname and verify `/healthz`, `/api/auth/*`, and the panel UI before routing any real clients to it.

Vercel Express and function configuration references: [Express on Vercel](https://vercel.com/docs/frameworks/backend/express) and [Project Configuration](https://vercel.com/docs/project-configuration/vercel-json).

## Deploy with Render

1. Create a Blueprint from this repository using the root `render.yaml`.
2. The Blueprint pins the service root and Docker build context to the repository root and uses its root `Dockerfile`, which builds `panel-website/`. For an existing service configured manually, set **Root Directory** to the repository root (blank), **Dockerfile Path** to `Dockerfile`, and **Docker Context** to `.`; a nested root is why Render can report that the root Dockerfile is missing. The image binds to port `10000` and the health check is `/healthz`.
3. The Blueprint does not use Render's paid-only `preDeployCommand`. It runs additive MySQL migrations at service startup, so leave `RUN_MIGRATIONS_ON_START=true`. Set all prompted variables as protected Render environment values.
4. Render does not provision this application's MySQL database in the Blueprint. Supply a persistent, reachable MySQL service and its `DATABASE_URL`. If reusing the live database, use the same `NEXUS_SERVER_CONFIG_KEY` as the current service and take a backup before deploying.
5. The Blueprint sets `autoDeployTrigger: off`; deployments remain manual. Add the Render hostname and `/api/auth/callback` to the OAuth configuration, and verify the service before considering any separately approved API cutover.

Render references: [Blueprint Specification](https://render.com/docs/blueprint-spec) and [Pre-deploy Command](https://render.com/docs/deploys#pre-deploy-command).

## Deploy with Railway

1. Create or select a Railway project and link the repository. From `panel-website/`, run `pnpm install --frozen-lockfile`, then `railway config plan` and review the plan. The Railway IaC definition builds from the repository root using the root `Dockerfile`, runs migrations as a pre-deploy command, and checks `/healthz`.
2. Set all required variables above as protected Railway variables before deployment. Provide a persistent MySQL database; the config intentionally does not create a second database or copy production records.
3. The service sets `RUN_MIGRATIONS_ON_START=false` because Railway runs the migration in its pre-deploy step. Update the OAuth callback allowlist for the Railway hostname.
4. `railway config apply` changes Railway infrastructure and may create/start the configured service. It has not been run as part of this source-preparation task; inspect the plan and apply only when you intend to provision there.

The config uses Railway's current TypeScript Infrastructure as Code (`.railway/railway.ts`), not the deprecated `railway.json`/`railway.toml` format. References: [Railway Infrastructure as Code](https://docs.railway.com/infrastructure-as-code) and [IaC Reference](https://docs.railway.com/infrastructure-as-code/reference).

## Migrations, builds, and operations

The Docker image uses Node 22, Corepack/pnpm, a frozen lockfile, `pnpm build`, and `pnpm start`. Render runs numbered additive SQL migrations at service startup; Railway uses its pre-deploy step; Vercel runs them in its Production build command only. Do not run multiple production migration commands concurrently; review migrations and maintain a database backup before a production cutover. The `/healthz` endpoint is a lightweight liveness check and does not verify MySQL availability.

Useful checks from this directory:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

## Shared API and data contracts

The website and native client rely on the same backend API and signed-device model. The website uses Manus OAuth sessions. Device enrollment and authorization require the authenticated user and proof of possession of a device's P-256 signing key; a Device ID by itself is not authorization. Customer expiry, enabled server assignment, device state, and applicable data caps are enforced by the API. Usage metering submitted by the client is not independently measured by a VPN gateway.

This deployment setup prepares a standalone service; it does not claim that a new host is already serving the VPN app. Preserve the current Manus API until a separate client/server cutover is explicitly requested, tested, and released.


## Owner MANAGER limits

The Owner-only **MANAGER** tab configures optional daily, weekly, and monthly caps for customer accounts and TWEAKS. Customer usage aggregates across all assigned servers while each server’s own cap remains independently enforced; TWEAKS usage aggregates all sessions for a shared plug while its plug-specific caps also remain active. Blank or zero means unlimited. Windows reset in UTC (daily at midnight, weekly Monday at midnight, monthly on the first). Migration `017_manager_period_limits.sql` is additive and does not backfill historical period usage, so new policy totals start from ledger deltas recorded after the period-limit migrations are applied. Usage reads and final reports remain available when access is blocked.
