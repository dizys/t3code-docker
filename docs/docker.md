# Docker for agents

Agents can build images, run containers and use Compose through a
Docker-in-Docker sidecar. The image has the Docker CLI, Buildx and Compose; the
daemon runs in a second container, added by an override file. It is off unless
you add that file.

## Security

The sidecar is **privileged**, and agents control its daemon. A malicious or
badly misled agent can therefore get root on your host. This is a convenience,
not a sandbox.

- For your own repositories with agents you supervise, the default is a
  reasonable choice.
- For unattended agents or code you don't trust, run the whole stack in a
  virtual machine, or try [Sysbox](#sysbox-experimental).

The host's Docker socket is not mounted, so your host's containers and images
are not visible through this daemon.

## Enable it

With the repository's Compose files:

```bash
docker compose -f compose.yaml -f compose.docker.yaml up -d
```

Use the same `-f` arguments for later commands, or set
`COMPOSE_FILE=compose.yaml:compose.docker.yaml` in `.env`.

`t3-doctor` then reports the engine version. An image published before this
feature has no Docker CLI; pull or build a newer one.

The override assumes the volumes in `compose.yaml`. The daemon resolves bind
mount sources itself, so if you mounted `/home/t3` or `/workspace` differently,
or added other directories that agents should mount into containers, give the
`docker` service the same mounts at the same paths.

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

## Sysbox (experimental)

[Sysbox](https://github.com/nestybox/sysbox) runs the sidecar without
`--privileged`, with root inside it mapped to an unprivileged user on the host.
Install it on the host, then add a third file:

```bash
docker compose -f compose.yaml -f compose.docker.yaml -f compose.docker.sysbox.yaml up -d
```

This combination has not been tested by this project. Check it on your host
with `T3_DOCKER_E2E_SYSBOX=1 scripts/test-docker-e2e.sh IMAGE`, and follow
Sysbox's own installation notes for your distribution.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `PGID` | `1000` | Group that can use the daemon's socket. |
| `T3_DOCKER_IMAGE` | `docker:29.10.2-dind` | The sidecar image. |
