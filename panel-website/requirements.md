
## Private customer workspaces and usage monitoring

- Every Admin sees and manages only customer assignments with their authenticated account ID in `vpn_customers.created_by_user_id`. Enforce this on customer listing, create, edit, extend, message, delete, broadcasts, and customer-linked device/audit endpoints; guessing an ID must never bypass the scope.
- The Owner's customer list and customer-derived overview metrics default to records created by the Owner. In the Owner's Admin account table, each Admin account opens a separate workspace where the Owner may view, create, edit, extend, message, broadcast to, and delete that Admin's customer assignments. Provide a clear return action to the Owner's own workspace.
- In website and native Panel customer lists, provide a copy icon for each linked customer that copies only that customer's full Device ID. Return the ID only through the authenticated, no-store, workspace-scoped customer-management API; never include it in public or unassigned-device responses.
- Owner and Admin may lock/unlock customer assignments only in the authorized customer workspace. Persist the state in `vpn_customers.active`, audit each action, and enforce it on the next successful authorization; unlocking never overrides expiry or data limits. An offline device cannot receive a remote lock until it checks in again.
- Admin broadcasts may target only that Admin's active customers. Only the Owner may see, manage, or broadcast to TWEAKS users; Owner TWEAKS metrics remain visible only to the Owner.
- Website and native Panel support individual customer messages and broadcasts. Admins may message their customers; Owners may choose their own customers, a selected Admin's customers, TWEAKS users, customers plus TWEAKS in the selected workspace, or all active customer accounts across every workspace plus active TWEAKS users.
- Owner broadcasts to all app users create inbox messages for every active, unexpired customer assignment with an active assigned server and one shared announcement for active TWEAKS. Nexus Lite surfaces these in Messages and posts its local notification on the next successful message poll; offline, unassigned, or otherwise ineligible installations cannot receive a message until they become eligible and check in. This is in-app polling, not guaranteed remote push delivery.
- Super Admin accounts sign in to the Website and native Panel with their username and password. The Owner can permanently remove a Super Admin's sign-in account directly; the account's sessions are revoked while its workspace/customer records and audit history are retained. Admin access-code accounts retain their existing revoke-then-delete flow.
- Show recently reporting sessions based on `updated_at` within the last two minutes and refresh the overview every ten seconds. Describe this as recent reporting, not proof that a VPN tunnel is currently connected; byte totals are accumulated reported traffic, not instantaneous rates. Customer counts and usage totals are scoped to the authenticated owner context and must not be limited by the customer-list page size.
- If a usage-session table is absent, show an explicit reporting-unavailable notice. Do not run or infer migrations as part of dashboard viewing or publication.

## Activity monitoring

- Add an Activity tab to both Owner and Admin navigation. List every registered device linked to the authenticated workspace's customer assignments, show its customer, server, registration/last-check-in state, and whether a recent usage session is reporting.
- Count a device as online only when an approved device has an eligible customer/server assignment and its usage session has updated within the last two minutes. Explain that this is a recent-reporting indicator, not independent proof of a live tunnel.
- Derive displayed upload/download rates from increases in each session's cumulative byte counters across successive Activity refreshes; never present a simulated or stale rate as live. Refresh Activity data every five seconds and show the report timestamp.
- Admin Activity contains only the Admin's customer devices and session data. Owner Activity defaults to Owner-created customer devices; it may additionally show active anonymous Free Plug sessions and aggregate rates, clearly labeled as sessions that cannot be tied to an individual device. Free Plug details remain unavailable to Admins.
- If usage reporting tables are absent, preserve the device roster and show an explicit reporting-unavailable notice; do not run migrations as part of viewing or publishing Activity.

## TWEAKS and shared server configurations

- The user-facing shared-plug feature is named **TWEAKS** in the panel and Nexus Lite. Internal `free_plugs` tables and API paths may remain for compatibility.
- The Owner can create and edit TWEAKS with an ordered list of supported servers. Existing TWEAKS retain their current server as the default. Nexus Lite keeps a selected TWEAK server locally and can switch/reconnect without changing the plug's usage or expiry identity.
- TWEAKS are offered only while the Device ID has no accepted customer assignment. After the panel accepts the Device ID, hide TWEAKS and show the customer's name, assigned server(s), remaining time, and remaining data. If assignment access is later removed, clear stale customer details and return to the unassigned flow.
- Admins can adjust the days and data allowance on shared TWEAKS; only the Owner can change their name, server configurations, active state, or delete them. Only the Owner can send server messages.
- Customer and TWEAKS limits accept KB, MB, GB, and TB using decimal units (1000-based), while customer enforcement stays cumulative. Admin and Owner can add/reduce customer days/data and TWEAKS days/data; adjustments are audited and must not silently underflow or overflow.
- A TWEAKS data allowance is cumulative and shared across all users and devices using that plug. It is not reset or divided per installation. The public API exposes only aggregate bytes used (also identified explicitly as `sharedUsageBytes`), limit, remaining bytes, and expiry state—never per-user or per-device TWEAKS usage. The Website, native Panel, and Nexus Lite Usage screen show the aggregate and daily/rolling-seven-day totals; Nexus Lite also shows its current-session traffic. Locally observed VPN counters appear immediately while the app reports them, and server aggregates remain authoritative across devices. Continue reporting counters and enforcing the exact server-provided byte cap.
- The server serializes anonymous session reports by plug, sums their cumulative counters idempotently, and denies new TWEAKS configurations once the shared cap is reached. Nexus Lite checks authorization online before starting TWEAKS and stops an active tunnel when a usage report reaches the cap, showing red `PLUG EXPIRED`. Customer authorization and daily/weekly/monthly server limits remain unchanged.
- TWEAKS expiry by its configured days remains installation-local; its data cap is shared globally. Usage is based on app-reported per-session counters, not independent gateway metering, so the aggregate is only as reliable as client reporting and can lag between reports.
- TWEAKS aggregate usage is visibly unavailable until the usage-session table migration is present; when unavailable, public TWEAKS authorization fails closed rather than issuing configurations without a working cap.

## Android panel app

- Provide a genuine native Android Panel app; do not embed or render the website in a WebView.
- Use the existing Nexus website as the source of truth: keep its public domain, authentication contract, API payloads, customer workspace scopes, and Owner/Admin authorization unchanged. Native screens call the website's authenticated `/api/...` endpoints directly.
- Restore the panel identity with `/api/auth/me`, retain the returned session cookie using Android encrypted preferences, send the configured website `Origin` and `Referer` on state-changing requests, and clear the server session on sign out.
- Native navigation and controls must preserve Owner/Admin visibility boundaries: Admins never see TWEAKS, bans, or Owner team controls; customer data stays within the authenticated Admin's workspace, and Owner workspace selection stays explicit.
- In the native customer workspace, provide scoped customer lock/unlock controls and native individual/broadcast messaging without opening or embedding the Website.
- Deliver native API-backed Overview, Activity, Customers, and Servers screens, plus Owner-only TWEAKS, device-ban, and Admin-account management surfaces. Keep the APK free of platform branding.

## Native Panel APK updates

- Keep the Panel native at all times; do not open, embed, or render the website as an update or fallback screen. Offline checks fail quietly and leave the current native UI usable.
- Check the same Nexus website origin for a Panel update manifest when the app becomes active, throttled to at most once per six hours. Download only HTTPS assets from the exact Nexus website host and `/panel-app-updates/` path.
- Before installation, verify manifest checksum and byte size, APK package ID (`com.nexus.panel`), higher version code, matching version label, and the APK signing certificate against the installed Panel app. Open Android's package installer for the user's confirmation; never claim or attempt a silent install.
- Stage the newly built, same-key-signed Panel APK and its versioned manifest into the website's public update directory before publishing the website. API-only website changes continue to appear directly in the native app and do not require an APK update.
- The first APK containing the updater must be installed manually; older Panel builds cannot check for updates because they do not contain updater code. Subsequent Panel builds can update through the website manifest and Android installer.

## Nexus Lite Android online updates

- Check the latest published release from the Nexus website's `/app-updates/latest.json` manifest on app launch and when the user taps the **App version** button in Settings. Show the installed version and report the available release version/result.
- Keep each ABI's public download URL under the Nexus website's `/app-updates/` path. APKs exceeding the Website container's size limit are stored as immutable Manus public-storage objects and reached through a same-origin Website redirect whose destination is taken only from the release manifest's `/manus-storage/public/` path.
- Download a compatible APK asset automatically, require an exact package ID match and a higher APK `versionCode`, verify its size and declared SHA-256 digest, then hand it to Android's package installer. Permit HTTPS redirects from the configured Nexus host to its Manus public-storage CDN; Android must also verify that the update is signed by the same certificate as the installed app.
- Use the Android installer confirmation for each direct APK update. The app must not claim or attempt silent self-installation; Android requires explicit user approval for an ordinary sideloading app, and may require the user to allow Nexus Lite as an install source.
- Keep updates hosted through the Manus-managed Nexus website. Do not create/publish GitHub releases, expose signing secrets, or change the configured website domain.
- In Settings, include a **WhatsApp Support** button and link icon that open the supplied WhatsApp contact without displaying the phone number in the app UI.

## Android VPN connection settings

- Provide a Connection section with a persistent Connection Retry switch and Custom DNS switch with validated primary and secondary IPv4 DNS fields. Custom DNS must be applied to both the Android VPN interface and the Xray resolver when the tunnel starts; changes apply on the next connection.
- Route DNS through the VPN tunnel. Show the active protocol's HTTP-proxy status and the primary host/SNI control as admin-profile-managed and not editable in the app, preserving locked server configurations.


## Owner account and server administration

- Admin access-code creation requires the Owner to enter the Admin's name first. Store that name with the account and show it in the Owner account list, one-time code reveal, and Admin identity after sign-in.
- Only the Owner can delete a server. Deletion is permanent and must be blocked while the server is referenced by any customer default assignment, customer server grant, or Free Plug; remove those references before deleting it.
- When creating or editing an SSH server, the Owner can optionally set an SNI hostname; preserve and validate the value in the encrypted server configuration and customer-delivered SSH configuration.
- The Owner can edit the name and configuration of any supported server protocol without replacing the server record or its customer/Free Plug references. Save updates the catalogue immediately; Nexus Lite clients receive changed customer configurations on their automatic assignment sync and active Free Plug configurations on their automatic public-plug sync.
- The Owner can create a separate `V2RAY/TCP` server by pasting a complete Xray/V2Ray JSON object with a non-empty `outbounds` array. Preserve the configuration fields unchanged through storage and delivery, and use the existing Xray/libv2ray engine; do not replace or alter the existing VLESS, structured TCP/TLS, or SSH engine paths. This protocol does not broaden the existing Free Plug eligibility rules.
- The Owner configures a `TLS/SNI Engine` server through dedicated panel fields—not by pasting JSON—for address, port, host, SNI, TLS insecurity, certificate pin, uTLS profile, WebSocket server URL, token, local-pin and IPv6 toggles, and host headers (one header per line); engine name is optional. Serialize the form internally through the existing encrypted server-configuration path and deliver it through customer assignment APIs. This is panel/configuration support only; it must not be represented as proof that Nexus Lite's VPN service can connect with this engine until native runtime integration and connection tests are complete. Do not add it to TWEAKS eligibility until that integration is validated.
- Free Plug edits persist and the catalogue refreshes after save, including when no field changed. Keep the existing Owner-only authorization, supported-server validation, and mobile-reachable save controls.
- Provide an explicit, accessible Sign out action in the authenticated panel navigation, including on mobile; revoke the current browser session through the existing logout endpoint.

## Device ID bans

- The Owner can ban and unban any canonical Nexus Lite Device ID, including IDs not yet registered. Admins cannot view or change the ban list.
- Bans block customer assignment creation and device enrollment/config authorization; the Nexus Lite app checks ban status while syncing, stops the VPN when the server confirms a ban, and displays “YOU'RE BANNED” in red. An offline device cannot receive an immediate remote stop; enforcement occurs on its next successful check-in.
- Banned status takes precedence over expired shared plug status. Show “PLUG EXPIRED” in red when access expires.

## Customer VPN usage and quota enforcement

- Sum idempotent per-VPN-session download/upload reports by customer on the server. Reinstalling Nexus Lite must not reset the panel's cumulative total or the configured cumulative data cap; the weekly display may reset, but the quota total does not.
- Before a customer tunnel starts, fetch the current assignment and server usage. Do not start a customer tunnel from a stale cached assignment when the latest quota cannot be verified. Offline server selection may remain cached, but starting a customer connection requires a successful policy refresh.
- At or above a positive data cap, deny customer configuration/selection authorization, continue allowing usage reads and final reports, and make the official Android app stop the active tunnel and show red `PLUG EXPIRED`. Zero remains unlimited. The app uses Xray's per-session byte counters; this is app-reported rather than independently metered by the remote VPN gateway.
- Keep server-specific daily/weekly/monthly byte caps, measured per customer and server. Amounts use exact decimal KB/MB/GB/TB units. UTC windows reset daily at 00:00, weekly Monday 00:00, and monthly on day one at 00:00. A server cap continues to apply even when the Owner configures a broader customer cap.
- Add an Owner-only **MANAGER** tab with independent optional daily, weekly, and monthly caps for customer accounts and TWEAKS. Customer Manager usage aggregates each customer's ledger rows across every assigned server; each assigned server's own cap also applies. A customer at its lifetime cumulative cap or a Manager-wide cap cannot switch servers, while usage reads and final usage reports remain available.
- TWEAKS Manager caps apply to each shared plug and aggregate its sessions across all users, devices, and assigned servers. The plug's own daily/weekly/monthly caps are independently enforced against the same aggregate usage. At a reached cap, stop issuing configurations and stop an active client on its next successful policy/report check; preserve final usage reporting and show aggregate public bytes only, never per-user data. Show red `PLUG EXPIRED` when access is blocked.
- Manager and server/plug caps accept exact decimal KB/MB/GB/TB amounts. Blank or `null`, and numeric zero, mean unlimited; positive limits are enforced when usage is greater than or equal to the cap. Daily, weekly, and monthly windows all use UTC reset boundaries. Migration `017_manager_period_limits.sql` is additive and does not backfill historical period usage; enforcement begins from recorded ledger deltas after migration 016/017 is applied.

## Nexus Lite Settings copy

- Keep the existing support, theme, app-update, Device ID, connection-retry, auto-connect, custom-DNS, and locked server/SNI controls. Remove duplicated technical rows and keep their explanations short; never display the WhatsApp number or make server settings editable.


## Server presentation and expiry countdown

- On Nexus Lite Usage and accepted-customer Settings, show customer name, remaining data, and a live remaining-time countdown in days, hours, and minutes; do not show customer-only details before the panel accepts that Device ID. For TWEAKS, show the existing per-install duration countdown and label expired access clearly.
- Owner and Admin may classify catalogue servers as FAST or SLOW for display and server selection. FAST uses the lightning mark (⚡); SLOW uses the sloth mark (🦥). These are operator labels, not bandwidth guarantees or QoS enforcement. Keep the existing per-customer server grant checkboxes and show tier labels in those choices.
- Only the Owner may create, update, or clear a server-specific message. Display the current message alongside the selected server in Nexus Lite for eligible assigned customers and shared Free Plug users; empty message removes it.
- Include server tier and message metadata in customer assignment, server selection/cache, and public Free Plug responses without exposing encrypted server credentials or widening existing customer/Free Plug access scopes.
- Add an additive migration for the server metadata. Do not apply it to the shared managed database without separate explicit authorization.

## Nexus Lite engine baseline

- Restore the original v0.2.3 Xray/libv2ray engine behavior without reverting later user-facing app features such as Device ID access, usage, settings, messages, and updates. Do not remove or alter the unrelated TCP/TLS and SSH paths while restoring the baseline. The later V2RAY/TCP engine/protocol must not remain enabled unless explicitly requested again.

## Panel design

- Refresh the panel with a polished, playful cyber-control style that stays readable, touch-friendly, and clear about Owner/Admin permissions. Keep labels concise and remove duplicate or unnecessary explanatory copy without weakening security or quota warnings.


## Exact customer and TWEAKS durations

- Customer and TWEAKS creation forms on the Website and native Panel accept days, hours, minutes, and seconds. Durations are validated as a positive total no greater than 36,500 days and submitted as integer `durationSeconds`.
- Customer access expires at the server-recorded creation/update instant plus the exact supplied duration; server authorization and active-session policy checks remain authoritative. Legacy date-only customer create/edit requests remain supported for compatibility.
- TWEAKS store exact duration seconds. Migration `018_exact_durations.sql` additively backfills existing rows from their configured days. Public listings, sync revisions, and Android local expiry use exact duration seconds; legacy API clients may still submit whole days. Do not apply migrations to the shared managed database without separate explicit authorization.

## Owner-controlled Admin server access

- The Owner can select one or more active servers for each Admin. Admin server catalogue results, customer create/edit selections, device authorization, customer server switching/config delivery, and usage reporting are restricted server-side to those selections; changing browser visibility alone is never sufficient.
- Existing Admins retain all active servers available before this feature until the Owner changes their selection. Newly created Admins have no server access until assigned. Removing a server leaves customer assignments and usage records intact, but devices cannot use that server until reassigned to a server still allowed for their Admin.
- Server access changes are Owner-only, same-origin protected, audited, and effective on the next successful API authorization/check-in. TWEAKS/public plug server access remains governed by its existing Owner-managed rules.
