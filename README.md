# Nexus Lite Updates

The Nexus Lite management panel website source is in [`panel-website/`](panel-website/). It contains the web client, the authenticated API backend used by the panel and VPN app, and additive database migrations. Deployment preparation is included for Vercel (`panel-website/vercel.json`), Render (`render.yaml`), and Railway (`panel-website/.railway/railway.ts`).

## Preserve the VPN app connection

The live panel and VPN app continue to use the existing shared Nexus Lite API at `https://vpncontrol-rvkz5jef.manus.space`. This repository is a source mirror; pushing code here does not change the running Manus service or point the VPN app at another API. Do not treat a Vercel, Render, or Railway deployment as a cutover: an independently deployed service will not automatically share the live database or receive the app's requests. Keep the existing service running unless a separate, tested app/API cutover and release is requested.

The website needs its Express backend, a persistent MySQL database, and the Manus OAuth configuration described in [`panel-website/README.md`](panel-website/README.md). GitHub Pages alone cannot run those APIs or the database. Provider configuration files describe deployment but do not provision resources until deliberately applied in the provider account.

No APKs, credentials, or populated environment files are included in this source export.
