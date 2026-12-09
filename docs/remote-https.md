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
  DNS name or IP and its issuer must be trusted by the remote client.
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

Enter the displayed HTTPS address and pairing code manually in a mobile client
that verifies the server certificate, and use WSS for the connected session.
Older HM-Remote QR/scanner implementations that infer HTTP from a bare
host:port must be updated; Desktop no longer emits those QR invitations. This
change does not concern the separate Android Device Server's
`harnessmate-mcp://` invitations. If an older Desktop was paired over untrusted
plaintext LAN, revoke and replace those device tokens.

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
