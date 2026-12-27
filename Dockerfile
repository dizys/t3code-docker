# syntax=docker/dockerfile:1

# T3 Code, packaged as a headless server.
#
# Two targets:
#   browser - the default (`latest`): core + Chromium, fonts, and both
#             browser-automation MCP servers.
#   core    - T3 Code, the setup service, the full non-browser OS toolchain,
#             mise and the harness installer. No browser.
#
# Neither bakes an agent CLI or a language toolchain: the first start installs
# them onto the /home/t3 volume (T3_PREINSTALL), where they stay.
#
# Build:  docker build -t t3code:browser .
#         docker build --target core -t t3code:core .
# `browser` is the last stage, so a plain `docker build` gets it.
# See README.md for the runtime contract.

ARG NODE_IMAGE=node:24-trixie-slim
ARG T3_BUILD_NODE_IMAGE=node:26.14.0-trixie-slim

FROM ${T3_BUILD_NODE_IMAGE} AS t3-build-node

# ---------------------------------------------------------------------------
# base - OS packages, trust anchors, the unprivileged user
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS base

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# Extra trust anchors. Drop PEM/CRT files into ca-certs/ to build behind a
# TLS-intercepting proxy; the directory ships empty and this is a no-op.
COPY ca-certs/ /usr/local/share/ca-certificates/extra/

# Debian's mirrors are reached over plain HTTP by default. Some proxies only
# relay CONNECT, so allow switching the sources to HTTPS at build time.
ARG APT_HTTPS=false

RUN set -eux; \
    find /usr/local/share/ca-certificates/extra -maxdepth 1 -type f \
         \( -name '*.crt' -o -name '*.pem' \) -exec cat {} + \
         > /usr/local/share/ca-certificates/extra-bundle.pem; \
    if [ -s /usr/local/share/ca-certificates/extra-bundle.pem ]; then \
      echo 'Acquire::https::CaInfo "/usr/local/share/ca-certificates/extra-bundle.pem";' \
          > /etc/apt/apt.conf.d/99-t3code-extra-ca; \
    else \
      rm -f /usr/local/share/ca-certificates/extra-bundle.pem; \
    fi; \
    if [ "$APT_HTTPS" = "true" ]; then \
      sed -i 's|http://deb.debian.org|https://deb.debian.org|g' \
          /etc/apt/sources.list.d/debian.sources; \
    fi

RUN set -eux; \
    apt-get -o Acquire::Retries=8 update; \
    apt-get install -y --no-install-recommends \
        ca-certificates curl wget gnupg \
        git git-lfs openssh-client \
        build-essential python3 python3-dev python3-venv pipx \
        tini gosu s6 util-linux \
        jq ripgrep fd-find bat sqlite3 \
        unzip zip xz-utils \
        less nano vim-tiny \
        procps psmisc htop file tzdata \
        qrencode iproute2 iputils-ping dnsutils nftables; \
    update-ca-certificates; \
    # Re-point apt at the merged store so later stages trust both the system
    # roots and any extra anchors, whatever the supplied bundle contained.
    if [ -f /etc/apt/apt.conf.d/99-t3code-extra-ca ]; then \
      echo 'Acquire::https::CaInfo "/etc/ssl/certs/ca-certificates.crt";' \
          > /etc/apt/apt.conf.d/99-t3code-extra-ca; \
    fi; \
    ln -sf "$(command -v fdfind)" /usr/local/bin/fd; \
    ln -sf "$(command -v batcat)" /usr/local/bin/bat; \
    git lfs install --system; \
    rm -rf /var/lib/apt/lists/*

# GitHub CLI from GitHub's own apt repository rather than Debian's. Debian
# trixie ships 2.46, and T3 Code refuses to read sign-in status from anything
# older than 2.81 - "GitHub CLI is too old to report sign-in status" - which
# makes the distro package useless for the one job it has here. This is the
# install method GitHub documents, and it carries both architectures.
#
# Deliberately unpinned: the repo keeps only the current version, so a pin
# would break the build the day it moves. The floor below is what actually
# matters, and it is asserted rather than assumed.
ARG GH_MIN_VERSION=2.81.0
RUN set -eux; \
    mkdir -p -m 755 /etc/apt/keyrings; \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list; \
    apt-get -o Acquire::Retries=8 update; \
    apt-get install -y --no-install-recommends gh; \
    rm -rf /var/lib/apt/lists/*; \
    installed="$(gh --version | head -1 | awk '{print $3}')"; \
    if [ "$(printf '%s\n%s\n' "$GH_MIN_VERSION" "$installed" | sort -V | head -1)" != "$GH_MIN_VERSION" ]; then \
      echo "gh $installed is below the $GH_MIN_VERSION T3 Code requires" >&2; exit 1; \
    fi; \
    echo "gh $installed"

# Optional payload metadata is image-owned. No server or connector payload is
# installed here. Native T3 tunnels use the compatible lazy cloudflared shim.
ARG CLOUDFLARED_VERSION=2026.11.1
ARG TAILSCALE_VERSION=1.104.5
COPY scripts/service-catalogue.mjs /tmp/service-catalogue.mjs
RUN set -eux; \
    apt-get -o Acquire::Retries=8 update; \
    mkdir -p /opt/t3-services; \
    node /tmp/service-catalogue.mjs /opt/t3-services/catalogue.json "$TAILSCALE_VERSION" "$CLOUDFLARED_VERSION"; \
    rm -rf /var/lib/apt/lists/* /tmp/service-catalogue.mjs
ENV T3CODE_CLOUDFLARED_PATH=/usr/local/bin/cloudflared

ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# The base image ships a `node` user on uid 1000. Reclaim it for `t3` so the
# common case (host uid 1000) needs no remapping at all.
ARG T3_UID=1000
ARG T3_GID=1000
RUN set -eux; \
    userdel -r node 2>/dev/null || true; \
    groupdel node 2>/dev/null || true; \
    groupadd -g "$T3_GID" t3; \
    useradd -m -u "$T3_UID" -g "$T3_GID" -s /bin/bash t3; \
    # An impossible hash permits key-only UsePAM=no sessions without ever
    # provisioning a password. OpenSSH rejects Linux's leading-! locked form.
    usermod -p '*' t3; \
    useradd --system --no-create-home --home-dir /run/sshd --shell /usr/sbin/nologin sshd; \
    mkdir -p /run/sshd /var/lib/t3code/services; \
    chmod 0755 /run/sshd /var/lib/t3code/services

# Mutable npm location for user globals (`npm i -g`). Nothing the image itself
# runs lives here: T3 Code is in /opt/t3, the browser MCP servers in /opt/t3-mcp,
# and agent harnesses install through mise into the persistent home. It is on
# the t3 user's PATH only (docker/user-env.sh), never the image-wide one: the
# directory is writable by t3, and root resolving `gosu` or `bash` out of it
# would hand root to whatever an agent dropped there.
RUN mkdir -p /opt/npm-global && chown -R t3:t3 /opt/npm-global

# `npm i -g` as the unprivileged user has nowhere to write by default - npm's
# system prefix (/usr/local) is root-owned. Point npm at the mutable prefix
# through the user's own config instead of a process-wide NPM_CONFIG_PREFIX:
# root's npm keeps using its root-owned prefix and creates no user-owned global
# state, while a plain `docker exec -u t3 npm i -g ...` still works. A project
# changing its own ~/.npmrc only redirects its own installs.
RUN printf 'prefix=/opt/npm-global\n' > /home/t3/.npmrc \
    && chown t3:t3 /home/t3/.npmrc

# User-only tool environment (the npm prefix, Go's GOPATH/bin and mise's
# shims, set by /etc/profile.d/t3-user-env.sh). Kept out of the image
# environment so root never has a user-controlled directory on PATH.
COPY docker/user-env.sh /etc/profile.d/t3-user-env.sh
RUN chmod 0644 /etc/profile.d/t3-user-env.sh

# mise - persistent, project-aware toolchains.
#
# Pinned to an exact release and verified against a committed checksum (both
# architectures) before the binary is installed. mise itself is image
# infrastructure: root-owned, not group/other writable, and launched by absolute
# path. Everything it manages - installed tools, the global config, its cache -
# lives in the unprivileged user's persistent home, so toolchains survive
# recreation without widening root's environment. docker/mise/config.toml lands
# at /etc/mise/config.toml: the lowest-precedence config every user and every
# `docker exec` reads, carrying the execution policy and the generated
# idiomatic allowlist.
ARG MISE_VERSION=2026.9.10
COPY docker/mise/ /opt/mise/
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) mise_arch=x64 ;; \
      arm64) mise_arch=arm64 ;; \
      *) echo "no mise build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    asset="mise-v${MISE_VERSION}-linux-${mise_arch}"; \
    curl -fsSL -o /tmp/mise \
      "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/${asset}"; \
    checksum="$(awk -v asset="$asset" '$2 == asset { print $1 }' /opt/mise/SHA256SUMS)"; \
    if [ -z "$checksum" ]; then \
      echo "no checksum for ${asset} in docker/mise/SHA256SUMS" >&2; exit 1; \
    fi; \
    echo "${checksum}  /tmp/mise" | sha256sum -c -; \
    install -m 0755 /tmp/mise /usr/local/bin/mise; \
    rm -f /tmp/mise; \
    install -D -m 0644 /opt/mise/config.toml /etc/mise/config.toml; \
    mise --version; \
    # The user-owned trees mise writes to, ready before the first tool install. A
    # persistent volume mounted at /home/t3 hides these image defaults but keeps
    # its own contents; mise recreates whatever it needs.
    mkdir -p \
      /home/t3/.config/mise \
      /home/t3/.local/share/mise \
      /home/t3/.local/state/mise \
      /home/t3/.cache/mise; \
    chown -R t3:t3 /home/t3/.config /home/t3/.local /home/t3/.cache

# ---------------------------------------------------------------------------
# core - base + full non-browser OS packages, T3 infrastructure, mise (from
# base), and the harness installer. No baked harness executables, no baked
# language runtimes, no browser.
# ---------------------------------------------------------------------------
FROM base AS t3-native-build
COPY --from=t3-build-node /usr/local/bin/node /usr/local/bin/node
COPY docker/runtime/ /src/docker/runtime/
COPY docker/harness/version.mjs /src/docker/harness/version.mjs
COPY scripts/build-t3-runtime.mjs /src/scripts/build-t3-runtime.mjs
# The one bundled version pin; scripts/bump-versions.sh refreshes it.
ARG T3_VERSION=0.1.18
ARG TARGETARCH
ENV npm_config_store_dir=/var/cache/pnpm
RUN --mount=type=cache,target=/var/cache/pnpm set -eux; \
    corepack enable; \
    case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) exit 1 ;; esac; \
    node /src/scripts/build-t3-runtime.mjs "$T3_VERSION" "$arch" /out/runtime; \
    stem="t3-${T3_VERSION}-linux-${arch}"; \
    mv /out/runtime "/out/${stem}"; \
    tar --sort=name --mtime=@0 --owner=0 --group=0 -czf "/out/${stem}.tar.gz" -C /out "$stem"; \
    mv "/out/${stem}" /out/runtime; \
    cd /out; sha256sum "${stem}.tar.gz" > SHA256SUMS

FROM scratch AS t3-runtime-artifact
COPY --from=t3-native-build /out/*.tar.gz /out/SHA256SUMS /

FROM base AS runtime

# The non-browser union: everything the old full target installed via apt except
# Chromium, fonts, and the baked toolchains. Browser-only packages live in the
# browser stage.
RUN set -eux; \
    apt-get -o Acquire::Retries=8 update; \
    apt-get install -y --no-install-recommends \
        clang lld cmake pkg-config gdb \
        ffmpeg imagemagick \
        postgresql-client redis-tools \
        # mise builds PHP from source, and people in the container cannot add
        # system packages. These are what its PHP plugin compiles against;
        # libgd-dev gives GD its JPEG, WebP and FreeType support.
        autoconf bison re2c \
        libxml2-dev libssl-dev libonig-dev libicu-dev \
        libcurl4-openssl-dev libsqlite3-dev libreadline-dev \
        libpng-dev libzip-dev libgd-dev libpq-dev; \
    rm -rf /var/lib/apt/lists/*

# Docker client only: no daemon runs in this image. compose.docker.yaml adds
# one as a sidecar and shares its socket at /run/t3-docker, which the default
# socket path links to, so every shell and service finds it without
# DOCKER_HOST. From Docker's own apt repository, unpinned like gh.
RUN set -eux; \
    mkdir -p -m 755 /etc/apt/keyrings; \
    curl -fsSL https://download.docker.com/linux/debian/gpg \
        -o /etc/apt/keyrings/docker.asc; \
    chmod go+r /etc/apt/keyrings/docker.asc; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
        > /etc/apt/sources.list.d/docker.list; \
    apt-get -o Acquire::Retries=8 update; \
    apt-get install -y --no-install-recommends \
        docker-ce-cli docker-buildx-plugin docker-compose-plugin; \
    rm -rf /var/lib/apt/lists/*; \
    ln -s /run/t3-docker/docker.sock /run/docker.sock; \
    docker --version; docker buildx version; docker compose version

ARG TARGETARCH

# T3 Code is image infrastructure. Its platform distribution installs into a
# root-owned prefix and is launched only through an absolute path, so nothing
# under a project, a mise shim, or a user npm prefix can select or replace it.
ENV T3_INFRA_PREFIX=/opt/t3 \
    T3_INFRA_NODE=/usr/local/bin/node \
    T3_INFRA_BINARY=/opt/t3/t3 \
    T3_INFRA_LAUNCHER=/usr/local/bin/t3-admin

# The native builder applies our source patch to the exact upstream release.
# Compiler dependencies stay in that stage; only its runtime enters the image.
COPY docker/runtime/ /opt/t3-runtime/
COPY --from=t3-native-build /out/runtime/ /opt/t3/
RUN set -eux; \
    # Root-owned and not group/other writable: the t3 user runs the server and
    # must never be able to modify it.
    chown -R root:root "$T3_INFRA_PREFIX"; \
    chmod -R go-w "$T3_INFRA_PREFIX"

# No baked harnesses and no Cursor installer. The harness installer (manager +
# provider integration + t3-harness CLI) arrives with the COPYs below and
# installs mise-managed executables into the persistent home at runtime.

COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
# T3 Code's supervisor: restarts it when the setup page asks, and otherwise
# ends the container when it exits, as `exec` did.
COPY docker/run-t3.sh /usr/local/lib/t3code/run-t3.sh
COPY docker/bin/ /usr/local/bin/
COPY docker/lib/ /usr/local/lib/t3code/
# Plain ESM modules shared by the setup service, the entrypoint and the shell
# helpers: the harness manager owns install/resolve, and the provider
# integration turns its selection into T3's per-provider `binaryPath`.
COPY docker/harness/ /opt/t3-harness/
RUN set -eux; mkdir -p /usr/local/lib/t3-node-runtime; \
    for command in node npm npx; do \
      ln -s /usr/local/bin/t3-node-runtime "/usr/local/lib/t3-node-runtime/$command"; \
    done
COPY docker/provider-integration/ /opt/t3-provider/
COPY docker/setup/ /opt/t3-setup/
COPY docker/services/ /opt/t3-services/
RUN mkdir -p /usr/local/libexec \
    && cc -std=c11 -Wall -Wextra -Werror -O2 /opt/t3-services/process.c -o /usr/local/libexec/t3-service-process
# The one-port router (T3_SINGLE_PORT): T3 Code and the setup page behind a
# single listener, for platforms and tunnels that route one port.
COPY docker/router/ /opt/t3-router/
COPY examples/ /opt/examples/
# T3 Code's client has no link to the setup console. The setup bridge is
# injected into its static shell: a Setup pill on the pairing screen, and a
# Setup entry in Settings that opens the console in a dialog. It probes for the
# console and changes nothing when it is absent, and patch.mjs fails the build
# if upstream moves the layout it relies on.
COPY docker/t3-client/ /usr/local/share/t3-client/
RUN "$T3_INFRA_NODE" /usr/local/share/t3-client/patch.mjs
# `t3` is the same immutable launcher under its user-facing name, for root's
# shell and anyone typing it. Nothing in the image resolves it by name: the
# entrypoint, the setup service and the helpers all use T3_INFRA_LAUNCHER.
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/lib/t3code/run-t3.sh /usr/local/bin/t3-* /usr/local/bin/cloudflared \
    /opt/t3-setup/credentials/askpass.sh \
    && ln -sfn t3-admin /usr/local/bin/t3

# The agent names, for `docker exec <container> claude` and friends: links to
# t3-agent, which runs the managed install as t3. They sit in their own
# root-owned directory at the end of the image PATH because T3 decides whether
# an agent is installed by finding its name on PATH: the entrypoint drops it
# from the server's environment, and login shells (which T3 also reads its
# PATH from) never get it, so an uninstalled agent reads as uninstalled.
RUN mkdir -p /usr/local/lib/t3-agents \
    && for agent in claude codex opencode grok cursor-agent muse; do \
         ln -sfn /usr/local/bin/t3-agent "/usr/local/lib/t3-agents/${agent}"; \
       done
ENV PATH=${PATH}:/usr/local/lib/t3-agents

ENV T3CODE_HOME=/home/t3/.t3 \
    T3CODE_HOST=0.0.0.0 \
    T3CODE_PORT=3773 \
    T3_WORKSPACE=/workspace \
    T3_AUTO_ADD_PROJECTS=1 \
    T3_PRINT_PAIRING_ON_START=0 \
    T3_SETUP_ENABLED=1 \
    T3_SETUP_PORT=3774 \
    T3_SETUP_BASE_PATH= \
    T3_SINGLE_PORT= \
    PUID=1000 \
    PGID=1000

RUN mkdir -p /workspace /home/t3/.t3 /home/t3/go \
    && chown -R t3:t3 /workspace /home/t3

VOLUME ["/home/t3", "/workspace"]
WORKDIR /workspace
EXPOSE 3773 3774 2222

# With one port, asked through it: that is the way in, so a router that is not
# answering is an unhealthy container even while T3 Code itself is fine.
# On that one port a dead setup page would otherwise stay green, so check it
# too (unless setup is disabled entirely).
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
    CMD ["/usr/local/bin/node", "/opt/t3-router/healthcheck.mjs"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["t3-serve"]

# Keep the per-commit stamp out of the browser dependency layers.
FROM runtime AS core
# Stamped last so a version change reuses every layer above it. IMAGE_VERSION is
# the release tag in CI and "dev" for a local build; the setup page shows both so
# you can tell at a glance which image is actually running.
ARG IMAGE_VERSION=dev
ARG IMAGE_VARIANT=core
ENV T3_IMAGE_VERSION=${IMAGE_VERSION} \
    T3_IMAGE_VARIANT=${IMAGE_VARIANT}
# The same stamp in a file: a recreated container can carry an older image's
# T3_IMAGE_* in its own environment, which wins over ENV but not over this
# (docker/user-env.sh reads it).
RUN printf 'version=%s\nvariant=%s\n' "$IMAGE_VERSION" "$IMAGE_VARIANT" > /etc/t3code-image
LABEL org.opencontainers.image.version="${IMAGE_VERSION}"

# ---------------------------------------------------------------------------
# browser - core + Chromium, fonts, and both MCP servers. No baked harnesses,
# no baked language runtimes.
# ---------------------------------------------------------------------------
FROM runtime AS browser

# Browser automation over MCP. T3 Code's own preview tools are hosted by the
# web/desktop client, so a phone-only setup has no eyes without this.
ARG CHROME_DEVTOOLS_MCP_VERSION=1.17.0
ARG PLAYWRIGHT_MCP_VERSION=0.0.88

RUN set -eux; \
    apt-get -o Acquire::Retries=8 update; \
    apt-get install -y --no-install-recommends \
        chromium \
        fonts-liberation fonts-dejavu-core fonts-noto-core \
        fonts-noto-color-emoji fonts-noto-cjk; \
    rm -rf /var/lib/apt/lists/*

# T3's server-hosted browser also runs inside Docker. Container and host
# namespace restrictions can block Chrome's sandbox; keep the container as
# the isolation boundary, as the browser MCP launchers already do.
ENV T3CODE_SERVER_BROWSER_SANDBOX=0 \
    CHROME_PATH=/usr/bin/chromium \
    CHROME_BIN=/usr/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
# Image infrastructure like T3 itself: root-owned so an agent cannot rewrite
# the server it launches, with the entry points linked into /usr/local/bin so
# the bare names t3-browser-mcp registers resolve for every user. The tree is
# reproducible: docker/browser-mcp pins the resolved versions and npm ci
# installs exactly that tree (refresh it with scripts/bump-versions.sh).
COPY docker/browser-mcp/package.json docker/browser-mcp/package-lock.json /opt/t3-mcp/
RUN set -eux; \
    node -e 'const p=require("/opt/t3-mcp/package.json"); for (const [name,value] of [["chrome-devtools-mcp",process.argv[1]],["@playwright/mcp",process.argv[2]]]) { if (p.dependencies[name] !== value) throw new Error("Browser MCP build arguments must match the checked-in manifest and lockfile: " + name); }' "$CHROME_DEVTOOLS_MCP_VERSION" "$PLAYWRIGHT_MCP_VERSION"; \
    npm ci --prefix /opt/t3-mcp --no-audit --no-fund; \
    npm cache clean --force; \
    for bin in chrome-devtools chrome-devtools-mcp playwright-mcp; do ln -sfn "/opt/t3-mcp/node_modules/.bin/$bin" /usr/local/bin/"$bin"; done; \
    chown -R root:root /opt/t3-mcp; \
    chmod -R go-w /opt/t3-mcp; \
    NODE_PATH=/opt/t3-mcp/node_modules node -e 'if (typeof require("playwright").chromium.launch !== "function") throw new Error("Browser audit API is unavailable");'; \
    playwright-mcp --help >/dev/null; \
    chrome-devtools-mcp --version
# The setup console's Environment page reports these as built.
ENV T3_PLAYWRIGHT_MCP_VERSION=${PLAYWRIGHT_MCP_VERSION} \
    T3_CHROME_DEVTOOLS_MCP_VERSION=${CHROME_DEVTOOLS_MCP_VERSION}

# Stamped last so a version change reuses every layer above it. IMAGE_VERSION is
# the release tag in CI and "dev" for a local build; the setup page shows both so
# you can tell at a glance which image is actually running.
ARG IMAGE_VERSION=dev
ARG IMAGE_VARIANT=browser
ENV T3_IMAGE_VERSION=${IMAGE_VERSION} \
    T3_IMAGE_VARIANT=${IMAGE_VARIANT}
# The same stamp in a file: a recreated container can carry an older image's
# T3_IMAGE_* in its own environment, which wins over ENV but not over this
# (docker/user-env.sh reads it).
RUN printf 'version=%s\nvariant=%s\n' "$IMAGE_VERSION" "$IMAGE_VARIANT" > /etc/t3code-image
LABEL org.opencontainers.image.version="${IMAGE_VERSION}"
