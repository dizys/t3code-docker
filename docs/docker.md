# Docker for agents

Agents can build images, run containers and use Compose through a
Docker-in-Docker sidecar. An override file adds it as a second container. The
sidecar also provides the Docker CLI, Buildx and Compose, so without that file
the T3 Code container has no `docker` command and the image is no larger.

## Security

> [!WARNING]
> **Turning this on gives agents a way to root on your host.** The sidecar is
> privileged, and agents control its daemon. A malicious or badly misled agent
> can use it to leave the container. This is a convenience, not a sandbox.

- For your own repositories with agents you supervise, the default is a
  reasonable choice.
- For unattended agents or code you don't trust, leave it off, or run the whole
  stack in a virtual machine that holds nothing else.

The host's Docker socket is not mounted, so your host's containers and images
are not visible through this daemon.

## Enable it

Read [Security](#security) first. Then, with the repository's Compose files:

```bash
docker compose -f compose.yaml -f compose.docker.yaml up -d
```

Use the same `-f` arguments for later commands, or set
`COMPOSE_FILE=compose.yaml:compose.docker.yaml` in `.env`.

Give the daemon a few seconds, then `t3-doctor` reports its version. Images
published before this feature don't set up the `docker` command, so pull or
build a newer one.

The override assumes the volumes in `compose.yaml`. The daemon resolves bind
mount sources itself, so if you mounted `/home/t3` or `/workspace` differently,
or added other directories that agents should mount into containers, give the
`docker` service the same mounts at the same paths.

## Turn it off

Leaving the override file out is not enough on its own: Compose would keep the
privileged sidecar running as an orphan. Remove `COMPOSE_FILE` from `.env` if
you set it, then run:

```bash
docker compose -f compose.yaml up -d --remove-orphans
docker ps --filter label=com.docker.compose.service=docker
```

The second command should list no sidecar for this project. If you use other
override files, such as `compose.tailscale.yaml`, keep their `-f` arguments in
the first one.

Everything agents created in the daemon stays on the `t3-docker` volume. To
delete those images, containers and volumes for good, find this project's two
volumes, whose names start with your Compose project name (`t3code` unless you
changed it), and remove them with `docker volume rm`:

```bash
docker volume ls --filter name=t3-docker
```

## Using it

**Published ports are on `docker`, not `localhost`.** They live in the sidecar,
so they never collide with ports on your host or in the T3 Code container:

```bash
docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=dev postgres:17
psql -h docker -U postgres
```

Publish on all the sidecar's addresses (`-p 5432:5432`). A port bound to
`127.0.0.1` cannot be reached from T3 Code. Testcontainers is already told to
use `docker`.

**The socket is at its usual path**, `/var/run/docker.sock`, in both containers.
Tools that mount it into a container of their own, as Testcontainers does for
its cleanup container, work without extra settings.

Agents tend to try `localhost`. Add this to your global `AGENTS.md`
([Context management](context-management.md)):

```markdown
Docker runs in a sidecar. Reach published container ports at `docker:<port>`,
not `localhost:<port>`, and publish with `-p 5432:5432`, not `127.0.0.1:…`.
```

## Limitations

- Bind mounts work from `/workspace` and `/home/t3`. `/tmp` and other paths are
  not shared, so mounting them gives the container an empty directory.
- As on any Linux Docker host, a container running as root creates root-owned
  files in mounted directories. Run it with `--user "$(id -u):$(id -g)"`.
- `t3-expose` publishes ports of the T3 Code container only, not
  `docker:<port>`.
- Images, containers and volumes are on the `t3-docker` volume. Setup's storage
  cleanup does not cover it; use `docker system df` and `docker system prune`.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `PGID` | `1000` | Group that can use the daemon's socket. |
| `T3_DOCKER_IMAGE` | `docker:29-dind` | The sidecar image. Its Docker CLI, Buildx and Compose are the ones agents use. Update it with `docker compose pull`. |
