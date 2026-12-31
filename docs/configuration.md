# Configuration

Environment variables (all optional except where noted):

| Variable | Default | Meaning |
| --- | --- | --- |
| `T3_PUBLIC_URL` | — | The address pairing links point at. Optional: without it, the one saved on the setup page or the hosting platform's is used. Setting it here fixes it. See [The public URL](remote-access.md#the-public-url). |
| `T3CODE_PORT` | `3773` | Server port inside the container |
| `T3CODE_HOST` | `0.0.0.0` | Server bind address inside the container. [Single-port Tailscale HTTPS](#single-port-tailscale-https) changes the wildcard default to `127.0.0.1`. |
| `T3CODE_TAILSCALE_SERVE` | `0` | Set to `1` to request native Tailscale HTTPS and [grant Tailscale operator access](remote-access.md#publish-t3-code-itself-over-tailscale-https) to processes running as `t3`. |
| `T3_ALLOW_DIRECT_BIND` | `0` | Set to `1` to keep `0.0.0.0` even with native Tailscale HTTPS and `T3_SINGLE_PORT`. |
| `T3CODE_HOME` | `/home/t3/.t3` | State directory (`userdata/state.sqlite`) |
| `T3_WORKSPACE` | `/workspace` | Absolute workspace directory, scanned for projects and used for New project, browsing and repository cloning defaults |
| `T3_STORAGE_SCAN_INTERVAL_MINUTES` | `60` | Minutes between background storage inventory scans. Set a whole number from 0 to 35791. Use `0` to skip the startup scan, scheduled scans and automatic folder sizing in Files. See [Storage measurements](storage.md#storage-measurements). |
| `T3_STORAGE_STALE_DAYS` | `0` | With automatic cleanup enabled, expire stale T3 scratch files and Node compile entries after 7–365 days. See [Maintenance](storage.md#maintenance). |
| `T3CODE_PROJECTS_DIR` | `T3_WORKSPACE` | Override the native New project directory independently of the workspace |
| `T3_AUTO_ADD_PROJECTS` | `1` | Register each Git checkout under the workspace in the background after the server becomes ready. Startup does not wait for the scan; temporary registration failures are retried. |
| `T3_PRINT_PAIRING_ON_START` | `0` | Create a pairing link at startup and print it to the log |
| `T3_PREINSTALL` | `default` | What the first start installs onto the volume: `default` (Claude Code, Codex, OpenCode and the toolchains), `all` (every agent and toolchain), `agents`, `toolchains`, `source-control` (glab, fj, tea, az), ids like `claude,go,glab`, or `none`. They combine (`default,source-control`); one on its own replaces the default |
| `T3_PAIR_TTL` | `30d` | How long links from `t3-pair` can be used |
| `T3_SETUP_ENABLED` | `1` | Run the setup page |
| `T3_SETUP_KEY` | *(generated)* | Password for the setup page. Without it, the first start generates one and keeps it on the volume, and the setup page can show and replace it. The log carries only a fingerprint of a generated key unless `T3_PRINT_SETUP_KEY=1`. |
| `T3_PRINT_SETUP_KEY` | `0` | Print a generated setup key to the log in full on a first/ephemeral start. Without it, only a SHA-256 fingerprint is logged. Prefer retrieving the owner-only key file; opt in only when the hosting platform has no shell. |
| `T3_SETUP_PORT` | `3774` | Setup page port inside the container |
| `T3_SETUP_BASE_PATH` | — | Serve the setup page under a path, such as `/__setup` |
| `T3_TRUST_PROXY_HEADERS` | `0` | Trust forwarding headers from the proxy in front of `T3_SINGLE_PORT` or the direct Setup listener. This preserves the external HTTPS scheme, host, path prefix and visitor address. Use `1` only when the listener is reachable solely through your trusted proxy or tunnel. Loopback requests from the in-container router remain trusted. `T3_SINGLE_PORT` doesn't need it for your `https://` [public URL](remote-access.md#the-public-url), only for other HTTPS hostnames or a proxy that changes `Host`. |
| `T3_SINGLE_PORT` | — | Also serve T3 Code and the setup page together on this port, the setup page under `/__setup`, for a tunnel, proxy or hosting platform that routes one port. See [Exposing it through one hostname](remote-access.md#exposing-it-through-one-hostname). |
| `T3_SETUP_ACCEPT_T3_SESSIONS` | `1` | Let a browser signed in to T3 Code with terminal access open the setup page without the key. `0` always asks for the key. |
| `T3_ALLOW_SUDO` | `0` | Give agents passwordless sudo in the container |
| `DEEPSEEK_API_KEY` | — | Used by the DeepSeek-through-OpenCode example |
| `PUID` / `PGID` | `1000` | Owner of files in the workspace bind mount. `PUID` must be nonzero. |

Volumes:

- `/home/t3`: state, agent credentials, installed agents and toolchains, and
  shell history. Back this up.
- `/workspace`: your repositories.
- `/var/lib/t3code/services`: optional service payloads, operation records and
  protected SSH/tailnet identities. Mount a named volume before installing a
  system service. The provided Compose file already does this.

### Single-port Tailscale HTTPS

With [Tailscale](services.md#full-container-networking-with-tailscale) connected,
set `T3CODE_TAILSCALE_SERVE=1` and `T3_SINGLE_PORT=8080`. The
[Compose override](../compose.tailscale.yaml) passes these settings through.
Replace the two port mappings in `compose.yaml` with `127.0.0.1:8080:8080`
for a proxy on the host. Setting `T3_SINGLE_PORT` alone does not publish it.

In this combination the launcher replaces `0.0.0.0` with `127.0.0.1`, even
when set explicitly. This keeps T3 Code from advertising Docker bridge and
direct tailnet HTTP addresses that clients may be unable to reach. LAN and
public proxies should use the router on port 8080. Docker port forwarding
directly to T3 Code on 3773 will no longer work.

To keep direct access as well, set `T3_ALLOW_DIRECT_BIND=1`. Unreachable
addresses may appear again. Other bind addresses are preserved. Without
`T3_SINGLE_PORT`, the quickstart's direct ports 3773 and 3774 work as before.

### VS Code Remote-SSH

SSH is installed on demand from **Setup → Access → SSH**. Paste your public
keys, review the listener, and enable it. Root and password login remain
disabled. A separate route connects that listener to your existing network or
an explicitly configured connector. Declaring the route does not publish a
Docker port or change a host firewall.

For VS Code, use the generated SSH configuration with Remote-SSH. The account
is `t3`, with the configured `PUID` and `PGID`. Host identity persists under the
protected services volume. See [Services](services.md) for network mappings,
Tailscale, Cloudflare, custom services and retained state.

The first start seeds T3's native project-folder preference from `T3_WORKSPACE`.
A folder you already chose in T3 is kept. Later changes, including clearing the
preference, are kept across restarts. Changing `T3_WORKSPACE` updates the default
only while it is still managed by the image. Explicit clone destinations always
take precedence.

**New project** creates repositories directly in `T3_WORKSPACE`, unless
`T3CODE_PROJECTS_DIR` is explicitly set. Existing projects keep their paths;
T3 state, credentials and scratch folders continue to use `T3CODE_HOME`.

The image maintains its own small T3 source patch for this behavior. Stable and
Nightly updates use verified builds of that patch. An existing selected upstream
runtime remains usable after an image upgrade; **Setup → Updates** offers the
integration update, including when its native version stays the same. See
[T3 Code updates](t3code-updates.md).

Installed agents and toolchains live under `/home/t3/.local/share/mise`, so they
persist when the whole home directory is mounted. With only the state directory
mounted (`/home/t3/.t3`), credentials and threads persist, and the next start
reinstalls the tools.

Agent CLIs normally store their sign-ins in `~/.claude`, `~/.codex`,
`~/.cursor`, `~/.grok`, Pi's `~/.pi`, OpenCode's XDG directories, Muse's `~/.config/muse`
and `~/.local/share/muse`, and the source control
CLIs in `~/.config/gh`, `~/.config/glab-cli`, `~/.config/tea`,
`~/.local/share/forgejo-cli` and `~/.azure`, and git its settings in
`~/.gitconfig` (who you commit as, and the credential helpers `gh` and `tea`
set up), which only persist when the whole home directory is mounted. The
container keeps them under `$T3CODE_HOME/agents` instead and links them back,
so a sign-in survives even when only the state directory is mounted. A directory you mount yourself, such
as the host's `~/.config/gh` to share its gh sign-in, is left where it is. Set
`T3_PERSIST_AGENT_CREDENTIALS=0` to leave them all where the CLIs put them.

**Watch out for anonymous volumes.** Because the image declares `VOLUME`,
running without `-v` still creates a volume, and it looks persistent from
inside. But recreating the container creates a new, empty one, and every
sign-in, thread and project stays behind in the old one. The container detects
this at startup and warns you:

```
[t3code] WARNING: /home/t3 is an anonymous volume. It survives a restart, but
[t3code]          recreating this container creates a new one and every agent
[t3code]          sign-in, thread and project is lost.
```

With a named volume or a host directory, the log says what it found instead.
The setup page says so too: **Server** marks the folder and lists the commands
below with the volume's own name filled in.

### Moving an anonymous volume to a named one

Copy it into a named volume while the container is stopped, then recreate the
container with that volume mounted. Nothing is lost, and the old volume stays
where it is until you remove it.

```bash
# 1. The anonymous volume behind /home/t3 (a 64-character hash)
docker inspect t3code --format '{{range .Mounts}}{{if eq .Destination "/home/t3"}}{{.Name}}{{end}}{{end}}'

# 2. Stop the container, and copy that volume into a new named one
docker stop t3code
docker volume create t3-home
docker run --rm --entrypoint sh -v <hash>:/from -v t3-home:/to \
  dizys/t3code-docker -c 'cp -a /from/. /to/'
```

3. Recreate the container with `-v t3-home:/home/t3`, or in Compose,
   `- t3-home:/home/t3` under `volumes:` with `t3-home:` declared at the end of
   the file, as in the [Compose example](../README.md#with-docker-compose).
4. Once the setup page shows **Home** as durable, remove the old volume with
   `docker volume rm <hash>`.

The copy runs in the image you already have, so it pulls nothing, and `cp -a`
keeps every file's owner and permissions. A state directory mounted on a volume
of its own (`/home/t3/.t3`) is not part of the copy; keep mounting it as before.

Helper commands in the container: `t3-pair`, `t3-login`, `t3-doctor`, `t3-storage`,
`t3-harness`, `t3-expose` and `t3-browser-mcp`. They all switch from root to the
`t3` user on their own, so plain `docker compose exec` is safe.

## Docker for agents

The Docker daemon is a separate, privileged sidecar enabled with
`compose.docker.yaml`. See [Docker for agents](docker.md).

## Building

```bash
scripts/build.sh                                 # t3code:browser
scripts/build.sh --target core
scripts/build.sh --platform linux/amd64,linux/arm64 --push --tag ghcr.io/you/t3code
scripts/smoke-test.sh t3code:browser             # starts it and checks that it works
```

`--variant` tells the test scripts which image they are testing. It is never
guessed from whether Chromium is present, so a digest reference needs it
(`--variant core t3code@sha256:…`).

Behind a TLS-intercepting proxy, put the CA certificate (PEM) in `ca-certs/` and
build with `--build-arg APT_HTTPS=true`.

Releases are mirrored from GHCR to Docker Hub at `dizys/t3code-docker`. See
[Docker Hub publishing](dockerhub-publishing.md) for account setup, verified
release copying, and retries without rebuilding.

## Moving off `full` and `slim`

New releases are published only as `latest`/`browser` and `core`. The `full`
and `slim` tags, their versioned forms such as `0.18.0-full`, and the `full`
and `slim` build targets are retired. Tags already published under those names
still pull the release they were pushed with, but they no longer move.

| Was | Use |
| --- | --- |
| `:full`, `:X.Y.Z-full` | `:latest` (or `:browser`), `:X.Y.Z` |
| `:slim`, `:X.Y.Z-slim` | `:core`, `:X.Y.Z-core` |
| `T3_BUILD_TARGET=full` | `T3_BUILD_TARGET=browser` |
| `T3_BUILD_TARGET=slim` | `T3_BUILD_TARGET=core` |

Change the image tag, then `docker compose pull && docker compose up -d`. Keep
the same volumes: state, sign-ins, threads and projects carry over.

Images up to v0.4 had the agents and runtimes built in. Coming from one of
those, the first start of a current image installs the default agents and
toolchains onto your volume in the background; install Grok, Cursor or Muse
from the Agents page, or set `T3_PREINSTALL=all`. Once the install finishes
the agents are signed in again. The `v0.4.x` tags still have the old images if
you need to roll back.
