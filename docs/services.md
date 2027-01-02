# Plugins and services

**Setup → Plugins** manages optional background services and commands you
install yourself. **Access → SSH** and **Access → Connections** use the same
service registrations and operations. Nothing is installed or enabled simply
by opening these pages.

Open **Installed** to inspect services, change settings, check logs or manage tools. In **Discover**, select **Install** to review the download or configure a service. Agent instruction packages remain under **Instructions → Plugins**.

- **Folder preview** serves a directory on loopback with Python. Choose a public directory without secrets or links to private files.
- **Mailpit** captures test email. Install its command first, then set the loopback SMTP and inbox ports. Point your app at the SMTP port and use Ports to open the inbox.
- Use **Toolchains** to install standalone commands such as Just, Watchexec and Lazygit. They stay there when you upgrade. An existing Playwright MCP installation appears under Installed when detected.

To change an existing plugin, open **Setup → Plugins → Installed**, select it and choose **Edit**. If the saved command differs from the catalogue, Setup opens the full service editor. If the pinned tool version is unavailable, reinstall it in **Toolchains** or explicitly choose another installed version before reviewing changes.

Published images check GitHub for additions to the v1 catalogue when you open Plugins. Setup keeps the built-in entries offline and in local dev builds. Opening Discover never installs software. Set `T3_PLUGIN_CATALOGUE=OWNER/REPO@FULL_COMMIT_SHA` to use a reviewed public catalogue. See [Create and test a system plugin](../plugins/AUTHORING.md) for local testing, distribution and the supported settings.

SSH, Tailscale and Cloudflare Tunnel payloads download only when you apply an
installation review. The image contains their exact architecture, source,
version and SHA-256 metadata, plus the small supervision infrastructure. It
continues to include the outbound SSH client used by Git and Vault.

**Toolchains → Service packages** lists each installed service package, its
exact version and the service that needs it. Mise manages these installations
in protected storage inside the services volume. SSH uses `openssh-server`,
`libwrap0`, `libwtmpdb0` and `libtalloc2`. Update or uninstall packages with
their service so dependency references and process recovery stay consistent.
Custom services use exact versions in your ordinary user Mise store.

The protected Mise instance ignores user and project configuration, environment
hooks and plugins. It uses only image-approved HTTP recipes with exact checksums.
Downloads are size-limited and verified before Mise installs them. A trusted
adapter inspects Debian and Tailscale archives before unpacking; no Debian
maintainer script or downloaded installer runs. Mise owns the resulting package
directories, installation inventory and uninstall.

Existing service installations continue to work. **Move packages to Mise** is
an explicit reviewed migration. It switches to the image-approved package
versions, preserving settings and identity. A running service restarts; a
temporarily stopped or disabled service stays stopped. Previous software stays
available for rollback until you uninstall the service.

## Storage and process ownership

The supplied Compose file mounts `t3-services:/var/lib/t3code/services`. This
root-owned volume holds verified system payloads, retained versions, SSH host
keys, tailnet state and system operation records. System services require this
mount and the normal root entrypoint. Do not share it between live containers.
Keep it with the home volume when recreating or restoring the container.

Custom registrations, operations and logs live under
`$T3CODE_HOME/setup/services/user`. Their tools remain in mise's normal home
storage. A named home volume or explicit bind mount preserves both. An anonymous
volume needs to be explicitly reattached when recreating the container. With
only `.t3` persisted, custom application files and tool installations elsewhere
in the home need their own persistent mounts.

User supervision writes launchers under `$T3_RUN_DIR`, which defaults to
`$T3CODE_HOME/run`. This directory must be writable by the container user and
allow execution. Docker tmpfs mounts default to `noexec`. If your home or state
storage uses `noexec`, set `T3_RUN_DIR` to a separate user-owned runtime mount
with `exec,nosuid,nodev`. Installed mise executables also need storage that
allows execution.

Tini remains PID 1. Independent s6 supervision domains manage system services
and user services. Custom commands start only after the worker drops its UID,
GID, supplementary groups, capabilities and ability to gain privileges through
setuid executables. They run as the container's user and share its filesystem
permissions, network and resource limits. They are not isolated from other
applications using that account. Their environment starts from a small explicit
base, without Setup keys or unrelated provider credentials.

## Set up SSH

1. Open **Access → SSH → Set up SSH**.
2. Paste one public key per line. Private keys and `authorized_keys` command
   options are rejected. Ed25519, ECDSA and RSA keys of at least 2048 bits are
   supported. Your existing Vault SSH credentials are for outbound connections;
   they do not authorize incoming login.
3. Choose the listener. **Container loopback** suits a managed connector inside
   this container. **Container interfaces** is required for Docker host port
   mappings and sidecars in another network namespace.
4. Review the download, port, authorized-key count and retained identity.
5. Add a connection and route, then test from your client. Compare the displayed
   host fingerprint before accepting it. Copy the SSH command or editor config
   from that route.

OpenSSH accepts public keys for `t3` only. Root, password, keyboard-interactive,
agent forwarding, X11 and tunnel-device access are disabled. TCP forwarding is
enabled for editor connections. Local readiness verifies the SSH listener. A
reported client test is explicitly labeled as user-reported evidence.
The SSH row, configuration and review show **SSH username: `t3`**. Copied
commands and editor configuration use that same account.

For an existing LAN or VPN, add an **Existing LAN, VPN or network** connection.
Publish the chosen port through your deployment, separately. For example, add
this entry to the `t3code` service's existing `ports` section and recreate it:

```yaml
ports:
  - "127.0.0.1:2222:2222"
```

This mapping is reachable only from the Docker host. Use the appropriate
private interface when reaching it over a trusted network, with matching
firewall rules. Select **Container interfaces** in SSH. Keep your existing
home and services volume mounts during recreation.

## Connections and tunnels

Connections identify who owns the network path. Host Tailscale, a Cloudflare
sidecar and an existing VPN remain externally managed. Registering one does
not adopt its process or change its configuration.

The managed Tailscale connector defaults to **Published routes only**, using
userspace networking without `/dev/net/tun` or extra network capabilities.
Existing installations keep this mode. Install and enable it in Plugins, choose
**Start sign-in**, and authorize the device in Tailscale. Add a connection owned
by **Tailscale managed in Plugins**, then add a **Tailnet TCP route** for a
declared service endpoint. Applying that route explicitly configures TCP Serve
forwarding to container loopback. Tailnet policy still controls client access;
the SSH server separately checks the client's public key. Sign out invalidates
the route's previous client-test evidence. Route changes use durable operations
and reuse the same operation when a response is lost.

**Publishing T3 Code itself?** Tailnet TCP routes only cover registered
optional services such as SSH. T3 Code, Setup and the single-port router
reserve their ports. Use [T3 Code's native Tailscale Serve integration](remote-access.md#publish-t3-code-itself-over-tailscale-https)
with full container networking. If clients still fall back to T3 Connect,
see [Troubleshooting](troubleshooting.md).

### Full container networking with Tailscale

Choose **Full container networking** when ordinary programs inside the container
need to reach tailnet machines. SSH from Vault, agent tools, HTTP/HTTPS clients
and TCP/UDP applications use the same Tailscale interface. Applications do not
need proxy settings. Tailnet access policy and the destination machine's
listeners and firewall still determine which connections succeed.

1. Apply the optional deployment override and recreate the container:

   ```bash
   docker compose -f compose.yaml -f compose.tailscale.yaml up -d
   ```

   For an existing deployment, merge the override's environment entry,
   `/dev/net/tun` device and `NET_ADMIN` capability into its existing service.
   Preserve its home and protected services volumes, workspace, ports and other
   settings. The host must provide TUN and nftables support. Use a private
   container network namespace; host networking is unsupported.

2. Open **Setup → Plugins → Tailscale → Edit configuration** and select
   **Full container networking**. The deployment checklist checks the opt-in,
   TUN device, capability, writable DNS configuration and kernel firewall.
   **Check again** refreshes these checks without installing or restarting.
3. Review and apply the change. Existing device identity, sign-in and published
   TCP routes are retained. New installations still need **Start sign-in**.
4. Check networking status in the service inspector. Sign-in, device approval,
   interface readiness and MagicDNS are reported separately. **MagicDNS
   verified** means the container's resolver resolved its own tailnet name to
   its assigned Tailscale address. Test the intended remote application too.

Services forwards only the tailnet suffix and tailnet reverse-DNS zones to
Tailscale. Public and Docker names continue to use the original DNS resolvers.
Existing search domains keep priority, followed by the tailnet search suffix
for short machine names. If MagicDNS is disabled in the tailnet, IP connectivity
can be ready while the console explains how to enable device names.

The root service manager owns the interface prerequisites, inbound filter and
loopback DNS relay. Custom services retain their ordinary user privileges.
Unsolicited inbound traffic through the kernel interface is blocked; replies
to outgoing connections are allowed. Explicit Tailscale TCP Serve routes retain
their existing forwarding behavior. Binding an application to `0.0.0.0` alone
does not publish it to the tailnet. Full mode does not accept or offer subnet
routes, and it offers an exit node only when you turn that on (below).

### Offering the container as an exit node

With full container networking, **Offer this container as an exit node** in
**Setup → Plugins → Tailscale → Edit configuration** lets other tailnet
devices send their internet traffic through this server. It is off by default.

1. Turn it on, review and apply. Tailscale restarts and advertises the exit
   node. The editor first checks that the container forwards IPv4, which Docker
   usually turns on already. IPv6 forwarding is usually off. The exit node still
   carries IPv4, but the Tailscale admin console then shows **Unable to relay
   traffic**. To turn on both and clear that warning, merge this into the
   service and recreate the container:

   ```yaml
   services:
     t3code:
       sysctls:
         net.ipv4.ip_forward: "1"
         net.ipv6.conf.all.forwarding: "1"
   ```

   Leave out the IPv6 line if the host's kernel has IPv6 disabled, because
   Docker cannot start the container with it.

2. Approve the exit node in the Tailscale admin console (**Machines**, open the
   device's exit node settings, then **Allow exit node routing**), or let an
   `autoApprovers` entry in your tailnet policy approve it. The Tailscale
   inspector in Plugins shows **Approve it in the Tailscale admin console**
   until then, and **Offered to your tailnet** afterwards.
3. On a device, choose this container in Tailscale's exit node menu.

The admin console also warns when key expiry is enabled. The exit node stops
when this device's key expires, until you sign in again. Disable key expiry for
the device there if you want to avoid that.

Traffic leaves through the server's public address, so websites see that
address and the server's provider carries the bandwidth. Your tailnet policy
decides which devices may use the exit node; `autogroup:internet` grants
internet access only.

Exit-node traffic cannot reach the server's private surroundings. Tailscale
already refuses private (RFC 1918), link-local, CGNAT and multicast
destinations and the subnets the container is attached to. Services adds its
own forward filter, independent of the Tailscale version, for those ranges
plus unique-local IPv6 (`fc00::/7`), loopback, reserved ranges and Azure's
platform address `168.63.129.16`. This covers Docker networks, the host's LAN
and cloud metadata at `169.254.169.254`. The inbound filter still keeps tailnet
devices away from the container's own listeners. Use a dedicated subnet router
if devices need the server's LAN.

Two limits remain:

- **Public addresses near the server are still reachable.** Anything the
  server reaches at a public address can be reached through the exit node,
  including the host's own public address and provider services on public
  addresses. Restrict exit-node use in your tailnet policy if that matters.
- **Exit-node DNS uses the container's resolver.** Devices using the exit
  node resolve names through it, so they may learn the private addresses of
  Docker-internal names such as other Compose services. They still cannot
  connect to those addresses.

IPv6 sites are reachable through the exit node only when the container also has
an IPv6 network. The forwarding setting alone does not provide one. Turning the option off, or switching to published routes
only, withdraws the exit node.

Stopping, disabling, signing out or losing the Tailscale connection restores
deployment DNS. Stop/disable removes the owned inbound and forward filters after the daemon
is confirmed stopped. Controller restart reattaches to the existing desired
run; container restart resumes enabled services. DNS changes are journaled
before writing and verified afterward, including recovery from interrupted
writes. Original DNS resolvers remain available as fallback while the relay
is being recovered.

Services preserves external DNS and firewall edits. Conflicting edits produce
a retryable error instead of overwriting them or claiming cleanup succeeded.
If a changed resolver still points at the managed listener, Services retains
ordinary DNS forwarding while the edit needs review. Restore deployment DNS
and retry the stop/disable operation. Removing the networking override on a
later recreation leaves fresh deployment DNS intact and does not adopt the
previous network namespace's firewall.

If the inbound filter cannot be checked, for example because the host is out of
memory, Services stops Tailscale and shows it as restarting. It checks the filter
again after a few seconds, then at most a minute apart, and starts Tailscale only
once the filter is verified. A changed filter or a missing requirement still
waits for your review.

Users who do not enable full networking keep the standard deployment. Opening
Services does not install Tailscale, request privileges or change networking.

A managed Cloudflare connector uses a named tunnel token held in protected
system storage. Its hostname, `ssh://` origin and Access policy are configured
with Cloudflare. A Cloudflare SSH route provides the required client-side
`cloudflared access ssh` command. Clients need cloudflared and must complete
the Access policy. Keep that provider configuration aligned with the registered
route. The console does not claim to have applied provider policy.

T3 Connect and Ports' HTTP quick tunnels keep their existing owners and
lifecycle. They use an on-demand verified cloudflared adapter and do not carry
raw SSH. The adapter's version probe does not download anything. The first real
tunnel needs network access; subsequent uses verify and reuse its cached
payload. Managed named tunnels and native quick tunnels have separate identities
and process ownership.

For a migration, add and test the replacement route before removing the old
one. Removing one route does not stop a shared connector. Managed tailnet route
removal also removes its recorded TCP forwarding. A connector or service with
registered routes cannot be uninstalled until those dependencies are removed.

## Add a custom service

Choose **Installed → Custom service**. Use a foreground command in one of
three modes:

- **Executable**: an absolute executable path and one literal argument per
  field. Empty arguments, spaces, quotes and shell characters stay literal.
- **Installed mise tool**: select exact installed versions and a binary they
  provide. Install missing versions in Toolchains, then resume the saved draft.
  Service resolution ignores project/home mise configuration and hooks, and
  never silently installs a missing version or changes to `latest`.
- **Shell script**: explicitly choose a shell and enter its code. Shell
  expansion and pipelines apply in this mode.

Choose the working directory, startup behavior, restart policy and optional
local HTTP or TCP health check. Process-only health reports **Running**. An
HTTP/TCP check can establish **Locally ready**, which still does not establish
external reachability. Checks use a declared loopback endpoint, a bounded
timeout and no redirects.

Advanced settings provide environment rows, saved Vault Token references,
declared endpoints and shutdown grace. Secret values stay in Vault and are
resolved only for the child. Tools and credentials remain dependencies even
when a registration is disabled. Remove or edit the registration before
removing one of its pinned versions or Vault entries. A changed executable or
credential requires a fresh configuration review before the service restarts.

The Python preview recipe demonstrates a custom HTTP service. Serve a selected
folder on loopback, then use Ports or a deliberately configured connection to
make it reachable. Declaring an endpoint alone never publishes it.

## Lifecycle, recovery and diagnostics

| Action | Result |
| --- | --- |
| Stop for now | Stops the owned process tree and pauses restarts for this container run. An enabled service resumes on the next container start. |
| Disable at startup | Stops it and persists the off state across restarts. Configuration, verified artifacts and identity remain. |
| Restart | Starts a reviewed run with the same pinned configuration. |
| Remove registration | Removes a custom registration and its console logs. Installed tools, application files and Vault entries remain. |
| Start | Starts an enabled but stopped service with its pinned configuration. It does not stop or restart an already running process. |
| Move packages to Mise | Reviewed migration of a legacy installation to protected Mise packages. Settings, identity and rollback software are kept. |
| Uninstall service | Stops it and removes installed software, old cached versions and unused dependencies. Packages referenced by another service or pending operation stay installed. Settings and identity are kept for reinstall; user tools are retained. |
| Sign out connector | Requests provider logout separately from stopping the daemon. Existing routes lose access until sign-in completes. |

Stopped services offer **Start**, without redundant Restart or Stop actions.
A failed stop keeps its stopped intent and retries with backoff, including
Tailscale DNS and firewall cleanup. An unavailable supervisor stays unknown
until it can be checked again; it is never treated as a confirmed stop.
Operation history and idempotency receipts remain available across new applies.
Uninstall is reported as complete only after file removal succeeds. Failed
cleanup leaves a disabled registration and a retryable operation error. Older
uninstall records may still have cached software: **Remove leftover software**
cleans it up explicitly. Reinstalling after removal requires downloading the
approved packages again. SSH host keys, tailnet state and saved configuration
stay in the persistent services volume.

Reviews expire after five minutes. Applying one commits an operation ID before
side effects begin. Closing the console does not cancel it. A lost submission
response keeps its operation key so **Check submission** reattaches to the same
work. Refresh the existing operation before creating another review.

Failed edits attempt to restore and check the previous configuration. A receipt
says whether recovery actually passed. Application data changes cannot be
rolled back with configuration. Keep another working access path when changing
an SSH listener or connector that you depend on.

Restarts back off and allow at most five retries within five minutes. A start
that fails unexpectedly, such as while the container is still starting, is
retried the same way and noted in the container log. Disable or
Stop for now overrides a queued restart. Supervision stops and collects the
owned process tree before a replacement starts. Set the container's stop grace
to at least 45 seconds when using the maximum 30-second service grace; the
supplied Compose file does this.

The inspector offers separate stdout/stderr, search, pause and bounded history.
Each stream retains at most two 256 KiB files. Cursor gaps are explicit. Known
Vault values and managed connector tokens are redacted before lines are
buffered or written. Arbitrary applications can print other sensitive data;
review output before sharing it.

Services supports one managed instance per catalogue service.
It does not expose arbitrary root formulas, cgroup hard
limits, encrypted identity export, or provider-policy editing. Rootless
containers can use custom services; system installs need the root entrypoint
and protected volume. Existing T3 runtime versions and Stable/Nightly selections
are independent of service operations.
