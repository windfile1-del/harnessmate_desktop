# Secure desktop remote access

The normal desktop UI and its HTTP service stay on loopback. A saved LAN switch or
`HARNESSMATE_LAN_ENABLED=1` can no longer open plaintext HTTP or WebSocket ports.
The remote listener uses HTTPS/WSS and requires the following environment settings
before starting the daemon/Electron process:

- `HARNESSMATE_LAN_HTTPS_URL`: the HTTPS origin clients will actually use, for
  example `https://desktop.example.test:8443`. The port in this URL is also the
  HTTPS listening port; if omitted it defaults to 443.
- `HARNESSMATE_LAN_HTTPS_CERT`: a PEM file with the server certificate and any
  required intermediate certificates. The certificate must match the advertised
  DNS name or IP. Use an issuer trusted by the remote client for manual pairing;
  v2 QR pairing can instead validate the explicitly confirmed leaf certificate.
- `HARNESSMATE_LAN_HTTPS_KEY`: the matching PEM private-key file. Store it outside
  the repository with access limited to the account starting the app.
- `HARNESSMATE_LAN_HTTPS_BIND` (optional): a numeric bind address, default
  `0.0.0.0`. Set it to the trusted LAN/VPN interface address when practical,
  and restrict inbound connections via the host firewall.

After configuring the identity, enable remote access in Desktop and restart the
daemon. The page shows the HTTPS address only when listening. Disabling remote
access closes that listener and its connections without affecting Desktop's
loopback UI. Invalid/missing settings or an unavailable HTTPS port never fall
back to plaintext. Do not expose the loopback control port through a plain
tunnel or reverse proxy: loopback is still a trust boundary, not an authenticated
public ingress.

When the listener is ready, generate a single-use code on Desktop. Scan the
v2 QR code in the mobile desktop-pairing screen or paste its complete
`harnessmate://pair` invitation. Confirm the exact desktop address and SHA-256
leaf-certificate fingerprint before exchanging the ticket. The named host or
IP must match an exact certificate SAN, not a wildcard. A manual connection
using only the HTTPS address and code requires system TLS trust; there is no
separate manual fingerprint field. An expired invitation, a changed certificate
or a hostname mismatch must not be accepted. Rotate the device pairing after
replacing a pinned certificate. QR tickets contain the HTTPS origin, the leaf
pin and a short-lived code, never a device bearer or the local desktop token. Use HTTPS for requests and WSS
only where a streaming subscription is needed.
Older HM-Remote QR/scanner implementations that infer HTTP from a bare
host:port must be updated; Desktop no longer emits those QR invitations. This
change does not concern the separate Android Device Server's
`harnessmate-mcp://` invitations. If an older Desktop was paired over untrusted
plaintext LAN, revoke and replace those device tokens.

## Paired mobile scope

`GET /api/v1/harnesses` advertises mobile capabilities. A missing capability
does not license a client to retry a restricted operation via a broader API.
The phone chooses a desktop-listed workspace and engine. A new session uses
manual permissions. Send a fresh request ID for each create or turn; reuse it
unchanged after a lost response and reconcile the returned ID/status before
sending further work. Only one active turn per session is accepted remotely;
other sessions can progress independently. A model-delegated request uses
`origin: "model"` after the phone prompts the user. It requires a manual,
non-AGY session and cannot be converted into a human CLI action. The paired
device is the authenticated principal, not its model: never give the model a
bearer token, a generic authenticated request tool or a tool to approve its own work.

The event cursor uses the last sequence actually returned. Continue from that
cursor while `hasMore` is true; use the scoped session feed rather than raw
plugin, attention, terminal or command-output channels. Workspace review
describes the current Git working tree, not ownership of changes by a task.
Renames are independent deletions and additions; staged and working changes
are separate. The changed-file list caps visible rows at 400. A text preview
is limited to 96 Ki UTF-16 code units or the provider's smaller limit.
Honor `hidden`, `redacted`, `binary` and `truncated`; do not retry through
unrestricted file APIs. Credential-pattern screening cannot guarantee removal
of every secret, so pair only a trusted mobile device and revoke lost devices
from the desktop.

For frontend development only, use `HARNESSMATE_DEV=1` to opt in to the
localhost Vite origin, optionally setting `HARNESSMATE_DEV_URL` to the exact
local development origin. Released/normal mode does not trust Vite's port by default.

Plugin IPC: low-level resource providers are no longer granted just because a
contract is public. Use the permission-checked SDK operations. The read-side
session-data contracts use the real session/workspace owner and current grants
(scoped reads need that workspace's `session:read` or an explicit global grant;
an unscoped projection always requires a global grant). Runtime writes are permitted only for the bound
runtime with a current grant for that session's workspace. This app-level policy
is not an operating-system sandbox for arbitrary same-user code. Sandboxed
plugin pages can call their own registered HTTP routes and public, non-resource
peer streams. For desktop-wide controls, use the supported typed bridge or an
explicitly trusted local module instead of proxying raw desktop HTTP or output streams.
