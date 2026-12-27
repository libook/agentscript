# Privacy Policy

English | [简体中文](PRIVACY.zh-CN.md)

**Last updated:** December 27, 2026

**Applies to:** the AgentScript browser extension (Chrome, Edge, Firefox) and the AgentScript host CLI/daemon (`agentscript`), distributed through the [libook/agentscript](https://github.com/libook/agentscript) repository and its GitHub Releases (current 0.7.x release line and later).

## 1. Overview

AgentScript is an open-source project (MIT License). It is a local tool made of two parts: a browser extension that stores and runs page scripts you have reviewed and approved, and a host CLI/daemon (`agentscript`) that lets an Agent running on the same computer invoke those scripts.

**We (the project maintainers) do not operate any backend server and do not receive, collect, sell, or share your data.** All data described in this policy is handled locally on your own device under your control. This policy explains what the software handles locally, why, how long it is kept, and how you can review, export, or delete it.

## 2. Data handled locally on your device

| Data | Source | Purpose | Storage and retention |
|---|---|---|---|
| **Approved scripts and metadata** (script source, `@match` / `@exclude` / `@methods`, name, description, version) | Entered, imported, or confirmed by you in the extension options page | Run a script when your local Agent invokes it by capability id | `storage.local` of the extension (never synced to a cloud); kept until you delete the script or remove the extension |
| **Previous-version snapshot** (the source, version and time of each script right before its last overwrite) | Saved automatically by the extension when an existing script is overwritten (approved update, editor save, config pack import) | Show the old-version diff in the options page and load the old source into the editor for recovery (never replaces a script silently) | `storage.local` of the extension (never synced to a cloud); one snapshot per script, 2 MiB total cap with oldest-first eviction; cleared when you delete the script, rename it, or remove the extension |
| **Debug snapshot** (collected only when you explicitly run `agentscript run --debug`: stage timings, redacted error and console text, selector misses, final page HTML, request/response headers and body shapes with sample values for the script's own `fetch`/`XHR` calls, WebSocket/EventSource connection metadata, random `debugId` and expiry time) | Collected by the extension during the invocation when you explicitly run `agentscript run --debug`; a summary is returned with that invocation's result to your local host and the Agent that requested it | Let you and your local Agent read it on demand with `agentscript debug show` to troubleshoot scripts; no telemetry or behavioral analysis | Kept only in the extension's session memory (`storage.session`, never on disk, never synced); one snapshot at a time, expires after 5 minutes, and is cleared by the next debug invocation, `debug clear`, extension reload, or browser restart; Cookie/auth values, sensitive fields and credential-like values are replaced with placeholders, emails/phone numbers/IDs/card numbers are partially masked, and page HTML is redacted locally; page-initiated requests, cookies and file contents are not collected; never written to the invocation log |
| **Editor trial-run data** (processed only when you click "Trial run" in the editor: the current editor source including unsaved changes, JSON parameters, page content of the temporary tab, and the stages, errors, console output, selector misses, final page HTML and script-initiated request summaries collected for that trial, redacted the same way) | Collected by the extension while running the temporary tab when you click "Trial run" in the options-page editor | Let you verify the current draft's page behavior and selectors before saving; not exposed to the Agent or CLI | Trial source, parameters and diagnostics are processed in extension memory only and shown in the trial dialog; never written to the script library, the invocation log, or the debug snapshot, and cleared when the dialog closes; the temporary tab is closed and page content is not retained; redaction rules match debug snapshots |
| **Dev session observations and state** (random session id, bound tab, initial origin and latest URL, start/end times and duration, network-observation authorization state; while a session is running also initial/final HTML snapshots of the bound tab's same-origin page, same-origin request metadata, headers and request/response body shapes with redacted sample values, WebSocket/EventSource connection metadata, and coverage gaps; plus, when you click "Finish & hand off to Agent", a read-only frozen hand-off snapshot with a random snapshot id and expiry) | Collected by the extension only while you run a dev session that you started from the toolbar popup, and frozen when you click "Finish & hand off to Agent" in the popup or the options-page "Dev session" panel | Maintain the time-limited read-only observation session and show status indicators (badge, page-top banner, popup, and the options-page "Dev session" panel); let you and your local Agent/CLI read the catalog and on-demand details with the read-only `agentscript capture` / `capture wait`, or discard the frozen snapshot with `capture clear`. The Agent/CLI cannot start or freeze a session | Active observations and session metadata stay in the extension's `storage.session` (session memory, never on disk, never synced) and are cleared on stop/clear, expiry, closing the bound tab, cross-origin navigation, extension reload or browser restart; a frozen snapshot is a read-only copy in a separate `storage.session` key and is kept at most 5 minutes (cleared on expiry, user stop/clear, starting a new session, `capture clear`, extension reload or browser restart); raw request/response bodies and sensitive values never enter the buffer (headers, URL parameters, sensitive fields, PII and page HTML are redacted before storage; request bodies and responses are kept as shapes/summaries, not full payloads) |
| **Website content** (page DOM, text, and values returned by an approved script) | Read by an approved script in a temporary tab, restricted to that script's approved site scope and HTTP methods | Return the script's result to your local AgentScript host on `127.0.0.1`, which passes it to the local Agent that requested it; the temporary tab is then closed | Processed in memory during the invocation and delivered to the local host; not retained by the extension as page content. A temporary local queue may hold undelivered messages until the host reconnects |
| **Direct-install page content** (content type and rendered text of a page whose URL path ends in `.agent.js`) | Opened by you in a browser tab | Let the extension tell you whether the page contains an installable script and offer to open the install flow | Only if you proceed, the candidate script source is held temporarily in `storage.local` until you install or dismiss it |
| **Tab URLs and load status** (including `pendingUrl` while a tab is loading) | Tabs opened for an invocation, and tab navigation events | Verify that a page is within the script's approved `@match` scope and not in `@exclude` before and after execution; detect `.agent.js` pages; wait for a tab to finish loading; close the temporary tab | Processed in memory. Tab URLs are not recorded as a browsing-history list, and are only stored as part of a pending direct-install item if you choose to install from a URL |
| **Invocation log** (capability id, name, version, timestamp, status, duration, executor name, executor-reported parameters when enabled, result size) | Calls received by the extension from your local host | Provide the "Invocation log" tab for auditing and troubleshooting; you can clear or export it | `storage.local`; at most 1,000 records or 30 days, whichever comes first. Parameter recording is on by default, can be turned off in Settings, and is truncated at 2,048 characters per call |
| **Extension settings** (interface language, concurrency, parameter-logging toggle, log export preferences) | Configured by you | Remember your preferences | `storage.local`; kept until you change them or remove the extension |
| **Pairing credential** (a random token issued by your local host during pairing) | Local pairing flow (`agentscript pair`, `http://127.0.0.1:19420/pair`) | Authenticate the WebSocket connection between the extension and your local host at `127.0.0.1:19420` | `storage.local` of the extension and `~/.agentscript/credentials.json` on the host; kept until you unpair or remove the extension / delete the state directory |
| **Host state files** (`~/.agentscript/`: `credentials.json`, `ipc-token`, `daemon.pid`, `daemon.log`) | Created by the local host CLI/daemon | Keep pairing credentials, the local IPC token, the daemon process id, and an operational log for troubleshooting (event names, executor names, timestamps, and error details) | Local file system only, never uploaded; kept until you unpair, stop using the host, or delete `~/.agentscript/` |

The extension and the host communicate only over the loopback interface (`127.0.0.1:19420`), using `ws://127.0.0.1:19420/executor` and the local pairing page `http://127.0.0.1:19420/*`. Scripts themselves can only make same-origin HTTP requests using the methods declared in their metadata and approved by you.

The optional `webRequest` permission (read-only network observation) is requested only inside the user gesture of clicking "Start" in the toolbar popup; denying it does not prevent DOM-only (page snapshot) dev sessions, and it can be revoked at any time on the browser's extension management page. When granted, non-blocking listeners read metadata, headers and request-body shapes only for requests of the bound tab whose origin matches the session's initial origin (never blocking or modifying requests), and may wake the background service worker to process queued events; after granting it the extension must be reloaded or the browser restarted for it to take effect. Page-world capture installs read-only wrappers around `fetch`, `XMLHttpRequest`, `WebSocket` and `EventSource` inside the bound tab's page (on by default, can be turned off in the popup; failures degrade automatically) and forwards redacted shapes to the extension background, which keeps them only in the session-memory buffer.

## 3. What we do not do

- We do not run any developer server, cloud service, user account system, or remote configuration.
- We do not collect telemetry, analytics, crash reports, advertising identifiers, or location data.
- We do not use remote code: all extension code is packaged in the extension, and the page scripts that run are scripts you edited, imported, or explicitly approved and that are stored locally.
- We do not sell, rent, or share personal data, and we do not use data for advertising, profiling, automated decision-making, or creditworthiness/lending purposes.
- We do not have access to your scripts, page content, invocation log, settings, or pairing credential.

The extension's only network endpoints are the local loopback addresses above. Clicking the "Releases page" / "Download installer" links opens `https://github.com/libook/agentscript/releases/latest` in a new tab; no data is sent by the extension to that site, and GitHub processes the visit under its own privacy policy.

Separately, when you run `agentscript upgrade` or install the host from source with Cargo, the host contacts GitHub Releases (or `AGENTSCRIPT_DOWNLOAD_BASE` if you configure a mirror) to check for or download updates and verify their SHA-256 checksums. Those standard HTTPS requests necessarily share your IP address and usual HTTP request details with GitHub; no scripts, page content, or logs are included.

## 4. Your choices and control

- **Review before running:** scripts can enter the extension only through your own editing, import, or explicit approval; the approval card shows the script's site scope, exclusions, allowed methods, and full code.
- **Scripts and settings:** delete or disable scripts in the options page; change language, concurrency, and parameter logging in Settings.
- **Invocation log:** clear all records, or export them to a local file.
- **Debug snapshots:** nothing is collected unless you run with `--debug`; clear a snapshot immediately with `agentscript debug clear`, or let it expire after 5 minutes or be replaced by the next debug invocation.
- **Editor trial runs:** nothing is executed or collected unless you click "Trial run" in the editor; a trial saves no script, writes no invocation log, creates no debug snapshot, and is not exposed to the Agent or CLI. Its diagnostics exist only in the open dialog and disappear when it closes.
- **Dev sessions:** nothing starts unless you click "Start" in the toolbar popup; stop or clear at any time from the popup, the page-top banner, or the "Dev session" tab in the options page, or simply close the bound tab (expiry, cross-origin navigation, extension reload or browser restart also ends and clears the session and its buffered observations). Clicking "Finish & hand off to Agent" freezes a read-only hand-off snapshot for at most 5 minutes, which you can discard immediately with "Clear frozen snapshot" or `agentscript capture clear`; the Agent/CLI can only read it with `capture` / `capture wait` and cannot start or freeze sessions. Page snapshots and redacted request summaries are kept only in `storage.session` and are never written to disk. The optional `webRequest` permission can be revoked at any time on the browser's extension management page, and the page-world capture switch can be turned off in the popup before starting a session.
- **Pairing and host data:** run `agentscript unpair <name>` or clear the credential in the extension; delete `~/.agentscript/` to remove all host state files.
- **Uninstall:** removing the extension deletes its `storage.local` data; removing the host deletes the installed binaries, and you can delete `%LOCALAPPDATA%\Programs\AgentScript` (Windows) or the Cargo install directory if applicable.

## 5. Security

- All script execution and data processing happen locally on your device. The host listens only on `127.0.0.1` and validates the WebSocket origin; pairing uses random tokens.
- The extension's Content Security Policy restricts connections to the loopback host, and the extension does not load or execute remote code.
- Approved scripts are limited to their declared sites (`@match` / `@exclude`), declared HTTP methods, and same-origin requests. This is a runtime guardrail for scripts you approve, not a sandbox against deliberately malicious code — read a script before approving it.
- Because the extension and the host run on the same computer, their loopback connection is not encrypted with TLS; it relies on the loopback interface boundary and token authentication.
- Dev-session observation is a read-only, user-started side channel; it does not alter script runtime boundaries or intercept/modify requests. Page-world wrappers and the page-top banner are observable and may be detected or removed by pages, and redaction is best-effort — dev-session snapshots and samples are untrusted troubleshooting data, not a security boundary or a complete capture guarantee (see `SECURITY.md` and ADR-0028).

## 6. Children's privacy

AgentScript is a developer/power-user tool and is not directed to children. We do not knowingly collect personal information from children under 13 (United States), below the applicable age of digital consent in the EU/UK (13–16 depending on jurisdiction), or under 14 (mainland China). The software does not transmit data to us, so we hold no personal information about any user, including children. If you are below the age required in your jurisdiction, use the software only with the involvement and consent of your parent or guardian.

## 7. Regional disclosures

### European Economic Area, United Kingdom and Switzerland (GDPR / UK GDPR / FADP)

- **Controller status:** The project maintainers do not receive or have access to any personal data processed by the software. The software processes data locally on your device under your control; we do not operate a service that processes personal data on our behalf, and no data is transmitted to us.
- **Legal bases (to the extent applicable law treats any local operation as processing requiring a basis):** providing the feature you request (Art. 6(1)(b) GDPR), your consent when you approve a script or enable optional features (Art. 6(1)(a) GDPR), and the legitimate interest of maintaining a secure and reliable local tool (Art. 6(1)(f) GDPR). We do not use personal data for profiling or advertising.
- **Your rights:** you have the rights to access, rectify, erase, restrict, object to, and port personal data, and to withdraw consent at any time. Because all data remains on your device, you can exercise these rights directly: view and export the invocation log, edit or delete scripts and settings, clear the invocation log, unpair the host, uninstall the extension, or delete `~/.agentscript/`. If you believe we hold data about you, you may contact us using the details below; we hold no user data.
- **Complaints:** you have the right to lodge a complaint with your local data protection supervisory authority (in the UK, the ICO; in Switzerland, the FDPO).
- **International transfers and automated decisions:** we do not transfer personal data internationally and do not carry out automated decision-making or profiling.
- **Representative and DPO:** we have not appointed an EU/UK representative or a Data Protection Officer because we do not process personal data on our own systems.

### United States (California and other state privacy laws)

- We do not collect, sell, or share "personal information" as defined by the California Consumer Privacy Act as amended by the CPRA (CCPA/CPRA), nor do we collect "sensitive personal information" to infer characteristics. In the preceding 12 months, we have not collected personal information from consumers for our business purposes, sold it, or shared it for cross-context behavioral advertising.
- We have no actual knowledge of selling or sharing the personal information of consumers under 16, and the extension is not directed to children under 13 (COPPA).
- We do not offer financial incentives for data and we do not use dark patterns. Rights to know, delete, correct, or opt out of sale/sharing can be directed to us via the contact below; since we hold no personal information, there is nothing for us to disclose, delete, or opt out of. You can delete local data as described in Section 4.
- Because the extension and host perform no tracking, there is no cross-site behavioral advertising and Global Privacy Control (GPC) / "Do Not Track" signals are respected by default (no data is collected or sold regardless of signal).
- Other state laws (e.g., Virginia, Colorado, Connecticut, Utah, Texas, Oregon) grant similar rights; we do not sell personal data, do not target advertising, and do not conduct profiling.

### Browser and extension stores

If you install the extension from Chrome Web Store or Firefox Add-ons, those platforms (Google, Mozilla) may collect installation, usage, and diagnostic data under their own privacy policies. We may see aggregate, anonymized statistics (such as install counts) in the developer dashboards, but we receive no individual user data from them.

## 8. Third-party Agents and services

AgentScript is designed to be invoked by an AI Agent of your choice. If you connect a third-party Agent, cloud AI service, or automation platform, that provider may receive data you or the Agent choose to pass to it (for example, script results). That transmission is initiated by you or your Agent outside AgentScript, and is governed by that provider's privacy policy. AgentScript itself sends data only to your local host on `127.0.0.1`.

## 9. Changes to this policy

We may update this policy to reflect changes to the software or legal requirements. We will change the "Last updated" date at the top and, for material changes, note them in the repository's release notes or `CHANGELOG.md`. The current version is always available at `PRIVACY.md` in the repository; previous versions remain in the repository's git history.

## 10. Contact

Questions about this policy or requests relating to your data can be submitted through GitHub Issues:

<https://github.com/libook/agentscript/issues>

Please do not post sensitive personal information in public issues. For security vulnerabilities, use the private reporting channel described in [SECURITY.md](SECURITY.md).

For Chrome Web Store Limited Use compliance: we certify that user data is not sold or transferred to third parties, is not used or transferred for purposes unrelated to the extension's single purpose, and is not used or transferred to determine creditworthiness or for lending purposes.
