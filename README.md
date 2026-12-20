# Nexus Lite Updates

The Nexus Lite management panel website source is in [`panel-website/`](panel-website/). It contains the web client, the authenticated API backend used by the panel and VPN app, and additive database migrations.

## Keep the VPN app connected

The live panel and VPN app continue to use the existing shared Nexus Lite API service at `https://vpncontrol-rvkz5jef.manus.space`. This repository is a source mirror; pushing code here does not change the running service or point the VPN app at a different API. The native app's API/update endpoints are not changed by this source export.

The web panel requires the Express backend, MySQL database, and Manus OAuth configuration described in [`panel-website/README.md`](panel-website/README.md). GitHub Pages alone cannot run those APIs or the database. To deploy from this source elsewhere, configure the same backend, database, OAuth, and Owner allowlist first.

No APKs, credentials, or environment files are included in this source export.
