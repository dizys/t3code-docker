# Troubleshooting

**A pairing link doesn't work, or says "Invalid pairing token".** The likely
causes, most likely first: the token came from the server's startup banner,
which expires five minutes after startup (use `t3-pair`); the link uses a
`172.x` or `192.0.2.x` address, which means no public URL was set when it was made; or the
token was already used. Tokens are single-use, so create one per device.

**The iOS app says "The environment credential is invalid", but pairing works
in a browser.** T3 Code thinks requests to your `https://` address arrive over
plain HTTP, so it refuses the address the app signed. A new code won't help.
With `T3_SINGLE_PORT`, set the same `https://` address as the
[public URL](remote-access.md#the-public-url), or see
[Exposing it through one hostname](remote-access.md#exposing-it-through-one-hostname)
if you use several. With your own proxy in front of port 3773, make it send
`X-Forwarded-Proto: https`.

**T3 Code keeps using T3 Connect even though Tailscale comes first.** T3 Connect
can hide a broken direct route. Check the environment's route panel. The server
may advertise a Docker bridge address (`172.x`) your device can't reach, or
Tailscale's inbound filter may block direct HTTP on port 3773. Remove stale or
refused public routes. Set up [native Tailscale HTTPS](remote-access.md#publish-t3-code-itself-over-tailscale-https)
with `T3CODE_TAILSCALE_SERVE=1`, `T3CODE_HOST=127.0.0.1` and the
[single-port router](remote-access.md#exposing-it-through-one-hostname).
From the affected device, check that
`https://<host>.<tailnet>.ts.net/.well-known/t3/environment` returns HTTP 200,
then refresh or reopen the app.

**Tailscale HTTPS says "Not connected", or pairing says "This server only
issues tokens for `http://.../mcp`".** Run `tailscale status` and
`tailscale serve status` where Tailscale runs. Check that Tailscale is signed
in and connected. Serve should list the tailnet HTTPS URL. For managed
Tailscale, check the [services volume](services.md#storage-and-process-ownership)
and make sure the T3 Code service user can run the CLI as a Tailscale operator.
**Published routes only** forwards selected ports. Use
[full container networking](services.md#full-container-networking-with-tailscale)
if T3 Code itself needs to reach tailnet devices.

Check the Serve and loopback settings above. If the error names an HTTP URL,
make sure any proxy preserves `X-Forwarded-Proto` and `X-Forwarded-Host` and
configure the [router](remote-access.md#exposing-it-through-one-hostname) with
your HTTPS public URL if the proxy uses the single port.
Repeat the HTTP 200 check above, remove the stale route and pair again over HTTPS.

**A provider is missing from Settings → Providers.** Each provider must be
turned on for the environment and signed in on the server; `t3-doctor` shows
both. Right after a first start, also check the setup page: the agent may still
be installing, or its install may have failed (for example, with no network at
startup). Press **Retry** on its row, or restart the container to try again.

**Terminals don't open.** T3 Code ships a prebuilt `node-pty` next to its binary
in `/opt/t3`. If terminals fail, check `t3-doctor` and the container log before
rebuilding anything.

**Files in my repository are owned by the wrong user.** Set `PUID` and `PGID` to
the output of `id -u` and `id -g` on the host, and recreate the container.

**`EACCES: permission denied, mkdir '/home/t3/.t3/userdata'`.** A volume is
mounted at the state directory and the container couldn't take ownership of
it. The container fixes ownership of such a mount at startup, but only when it
starts as root. If your platform forces a `user:` setting, it can't, and the
log says so. Either remove that setting and choose the user with
`PUID`/`PGID`, or `chown` the host directory to that user before mounting it.

**Chromium crashes.** Give it more shared memory with `shm_size: 1gb` (the
compose file already does) and keep `--no-sandbox`, which `t3-browser-mcp`
passes.

## An agent on a gateway

Open the gateway under **Setup → Gateways**. It says what's wrong and
offers the fix. If a thread fails with an authentication error after a key was
replaced, send the message again: the new key applies to the next turn. See
[Gateways](gateways.md#when-something-goes-wrong).
