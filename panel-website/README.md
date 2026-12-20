# Nexus Lite

Native Kotlin client starter and Node.js control-plane API for Nexus Lite (`com.nexus.lite`). The backend owns device approval state. A client-supplied device ID is only an app-instance identifier; proof of possession of a registered Android Keystore public key is required for enrollment and authorization checks.

## Current scope

Implemented: Manus OAuth sign-in for the Owner/Admin panel; a configured bootstrap Owner; Owner-created Admin invitations; named VLESS/V2Ray and SSH server catalogue entries; customer records with expiry, data cap, Device ID and selected server; MySQL-backed users/sessions/devices/challenges/audit events; signed device enrollment; role-checked device actions; and customer/server-aware authorization checks.

The native Nexus Lite client is in `android/app/`. It uses the supplied `android/app/libs/vpnengine.aar`, already declared as the app's libv2ray/Xray core dependency, with Android VPN consent, foreground `VpnService`, TUN fd handoff, and protected Xray sockets. VLESS and VLESS-over-TCP/TLS through the app's HTTP CONNECT bridge run through Xray; SSH uses the SSH transport plus the Xray TUN. The supplied AAR matches the existing dependency and is not a separate engine replacement. End-to-end connections still require live-device testing. Read [android/README.md](android/README.md) for build prerequisites and limitations.

The separate `android/panel/` module is a native Jetpack Compose app (not a WebView). It signs in through the Nexus panel API, restores the server session with `/api/auth/me`, stores the cookie in Android encrypted preferences, and makes role-scoped requests directly to the configured website origin. Build it from the repository root with `ANDROID_HOME=/home/ubuntu/Android/Sdk ./android/gradlew -p android :panel:assembleDebug`; the debug APK is written under `android/panel/build/outputs/apk/debug/`.

Not implemented yet: Android app OAuth/device registration, gateway-issued VPN leases, independent gateway-side traffic metering or remote session termination, subscriptions, premium billing, and outbound invitation email. Customer usage is metered by the app's Xray session counters and submitted as idempotent server-side snapshots; it is not independently verified by the remote VPN gateway. The VLESS path remains unverified against a live gateway on a physical device; do not treat the client as production-ready.

## Runtime configuration

The managed project must provide `DATABASE_URL`, `MANUS_PROJECT_ID`, `MANUS_OAUTH_PORTAL_URL`, and `MANUS_OAUTH_API_URL`. The platform supplies the Manus OAuth values. The managed database is enabled and the server runs numbered additive SQL migrations in `migrations/` at startup.

Set `VPN_ADMIN_EMAILS` as a protected project environment secret and put the bootstrap Owner's exact Manus OAuth email first (lowercase). Only that first email becomes Owner; any other entries do not grant access. The Owner can invite Admins from the panel. An invited identity receives Admin access when it signs in with the invited email, and only the Owner can revoke it. Until the bootstrap email is configured and its owner signs in, no account can administer the panel; there is intentionally no “first visitor becomes Owner” fallback. Previously allowlisted accounts without a current Owner invitation are not authorized as Admins.

Install and run:

```sh
pnpm install
pnpm dev
```

Build and serve:

```sh
pnpm build
pnpm start
```

The process listens on `PORT` or 3000. The application expects the platform's HTTPS reverse proxy in Preview/production. OAuth callback is `/api/auth/callback`; callback origin is derived from the public request origin, and OAuth state is bound to a short-lived HttpOnly cookie. Browser sessions use a random opaque token stored only as a SHA-256 hash in MySQL. No OAuth access token is persisted.

## Android device enrollment contract

The Android app should generate an installation UUID and an EC P-256 signing key pair in Android Keystore. Export only the SubjectPublicKeyInfo public key as PEM. Keep the private key on-device. The app should send a current Manus OAuth access token as `Authorization: Bearer <token>`; the backend verifies it by calling Manus `GetUserInfo`.

1. `POST /api/devices/challenge` with JSON `{ "deviceId": "<installation UUID>", "publicKeyPem": "-----BEGIN PUBLIC KEY-----..." }` for an unregistered device. The response contains `challengeId`, `messageToSign`, `purpose`, and an expiry.
2. Sign the returned UTF-8 `messageToSign` using `SHA256withECDSA` and the device private key. Encode the DER signature with standard Base64.
3. `POST /api/devices/enroll` with `{ "challengeId": "...", "signatureBase64": "...", "label": "My phone" }`. If the Device ID is assigned to an active customer with an unexpired assignment on an enabled server, the signed device is accepted/approved; otherwise it is stored as `pending`.
4. For an existing device, request a challenge with the device ID and no public key. Sign the returned message and call `POST /api/devices/authorize` with its challenge ID and signature. A response of `authorized: true` means both the signed device and customer/server assignment are eligible; it is not a VPN session or gateway credential.
5. `GET /api/devices/me` returns the authenticated user's own devices plus the assigned customer/server name and configured data cap, where present.

The canonical signed message is returned verbatim by the server and has this exact structure:

```text
vpn-device-v1\n<challengeId>\n<nonce>\n<internalUserId>\n<deviceId>
```

Challenges expire after five minutes and are consumed once. The server accepts only EC P-256 public keys. A device ID is unique across the service; a different owner or key cannot claim an existing ID. A revoked device ID cannot re-enroll; the client must create a new app-installation identity or the admin system must add an explicit reinstatement flow.

## Admin API

All admin endpoints require a valid website session cookie and an active server-side admin role. The web panel and native Android Panel share the same API authentication contract; Android bearer tokens are not accepted on admin routes.

- `GET /api/admin/overview` — status counts and user/device totals.
- `GET /api/admin/devices?status=pending&q=...` — device list, limited to 200 rows.
- `GET /api/admin/audit` — latest 50 audit events.
- `POST /api/admin/devices/:internalDeviceRecordId/action` — JSON `{ "action": "approve" | "reject" | "revoke" }`.
- `GET /api/admin/servers` — all server entries for Owner, active Owner entries only for Admin.
- `POST /api/admin/servers` and `POST /api/admin/servers/:id/status` — Owner-only create/enable/disable.
- `GET /api/admin/customers` and `POST /api/admin/customers` — Owner/Admin customer management; a new assignment must select an active Owner-created server and a UUID Device ID.
- `GET /api/admin/team`, `POST /api/admin/team/invites`, and `POST /api/admin/team/invites/:id/revoke` — Owner-only Admin invitations and revocation.

Allowed manual device transitions are `pending -> approved`, `pending -> rejected`, and `approved -> revoked`; manual approval requires an active customer/server assignment. Matching customer assignment also auto-approves a newly enrolled signed device. Expired customers, inactive customer records, disabled servers, and customer assignments at their cumulative data cap fail configuration authorization. The app preserves customer-session totals on the server across reinstalls and disconnects its own tunnel at the cap after a fresh usage check; this is client-reported metering, not independent gateway enforcement. Usage read/report routes remain available at the cap for accounting. Every administrative mutation and authorization check is written to the audit log.

## Security notes

Use HTTPS only outside loopback development. Do not put device private keys, bearer tokens, gateway passwords, or admin secrets in the APK, browser bundle, database audit details, or request logs. Device routes are rate-limited where challenge creation can be abused. Admin routes use server-side role checks. Device IDs in URLs are never authorization: every operation checks the authenticated owner or administrator role.
