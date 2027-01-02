# Add a plugin to Discover

Use a plugin when Setup can help someone configure, monitor or manage a service. For a standalone command like Just or Lazygit, use **Toolchains → Add a tool**. For a one-off process, use **Plugins → Installed → Custom service**. Agent packages belong in **Instructions → Plugins**.

## Try a service locally

Use Node 24 or newer from the repository root. You can preview a plugin before opening a PR or building an image. No GitHub account or running T3 instance is required for this step.

1. Pick a public Mise registry tool. Run `mise registry <id>` and check the executable's help. The v1 service format supports a foreground program named like its registry ID that accepts one or more separate `--flag 127.0.0.1:PORT` pairs. Check that it opens **no other listeners** by default.
2. Run `node plugins/author.mjs service example`, replacing `example` with the registry ID. This creates one file in a new folder and refuses to overwrite existing work.
3. Edit the generated name, description, flags, labels and ports. See [Mailpit](mailpit/plugin.json) for a working two-port example. This is the complete form of a single-port recipe.

```json
{
  "schema": 1,
  "name": "Example",
  "description": "Inspect development events in a local dashboard.",
  "adapter": "service",
  "tool": "example",
  "ports": {
    "port": { "label": "Dashboard port", "default": 8080, "flag": "--listen", "protocol": "http" }
  }
}
```

4. Run the following commands after editing the manifest.

```sh
node plugins/author.mjs build
node plugins/author.mjs check
node --test tests/system-plugins.test.mjs
node scripts/console-preview.mjs
```

5. Open [Discover in the local preview](http://127.0.0.1:23785/__setup/#services/available). Search for the plugin, cancel an install, then install it. Choose a different port. Review the command and confirm. Check that the plugin moves to Installed and reopening Edit shows the new port. Test keyboard navigation and a narrow viewport. Reload after editing the manifest. Restart the preview to reset disposable state.

The preview simulates downloads and health checks. The example ID illustrates the schema only. Verify a real program before submission.

## Test real software

For example, to resolve Mailpit and then test the download in a temporary Mise store, run

```sh
node plugins/verify-tool.mjs mailpit
node plugins/verify-tool.mjs mailpit --download
```

Inspect the source before downloading. The temporary store is deleted on exit and does not isolate program execution. Use a disposable container for unfamiliar software.

Build a [local image](../CONTRIBUTING.md) after rebuilding the index. Use a fresh home, service volume and workspace. Open **Setup → System → Plugins → Discover**. Test installation, port conflicts, readiness, stop, restart, settings edits, removal and reinstall. Confirm a request reaches the application and no port is published by default. Remove the service before removing its pinned tool in Toolchains. Check supported architectures.

For the browser regression suite, point `NODE_PATH` at a development installation of playwright-core and `CHROME_PATH` at Chromium, then run `node scripts/system-plugins-ui-audit.mjs`. It checks the five starter plugins with disposable data. Set `PLUGIN_SHOTS` to choose a screenshot directory.

## Supported fields and limits

- The folder name is the stable ID. Start with a lowercase letter and use up to 36 more lowercase letters, digits or hyphens. Keep the tool ID and flag meanings stable across updates.
- Use numeric schema 1. Service and preview names allow up to 100 characters. Other names and all descriptions allow up to 160. Names and descriptions cannot be blank or contain a null character. The tool must match the folder ID.
- The service adapter generates a version selector, one to eight port fields, an enable switch and a review. Each port key starts with a lowercase letter and can have up to 30 more lowercase letters, digits or hyphens. Reserve `port` for the primary health endpoint. Avoid `cwd`, `version`, `enabled` and `constructor`.
- Each port has a label of at most 60 characters, a distinct integer default from 1024 through 65535, a distinct lowercase long flag such as `--listen`, and protocol `http` or `tcp`. HTTP health checks request `/`. TCP checks connect to the port. Setup passes literal arguments, pins the selected version and restarts on failure.
- The optional `node plugins/author.mjs new <id>` command creates a tool-only entry for a curated catalogue. These entries use Toolchains and omit ports.
- SSH, Cloudflare Tunnel and Tailscale use trusted managed adapters. Folder preview uses the image's Python. Playwright MCP is detected in browser images. New privileged operations, secrets, arbitrary arguments and other settings need a reviewed application change. Manifests cannot include scripts, installer URLs or HTML.

## Share a plugin

Submit the plugin folder and generated [v1 index](../docker/setup/system-plugins.v1.json) in a PR. Include the source, supported architectures, network exposure, storage and uninstall behavior, plus the checks you ran. Leave out binaries, screenshots and credentials. If two contributions touch the index, merge the folders first and regenerate it. CI checks the result.

Published builds fetch additions from the upstream main branch at `docker/setup/system-plugins.v1.json`. Reopening Plugins after an hour can refresh the list independently of image releases. The image's recipes win for existing IDs. New entries appear after merge on builds that support their adapter. Installation always requires review.

To preview a public fork before merge, run `node scripts/console-preview.mjs --github OWNER/REPO@FULL_COMMIT_SHA`. For an actual container, set `T3_PLUGIN_CATALOGUE=OWNER/REPO@FULL_COMMIT_SHA` and recreate it with the same volumes. Use a reviewed 40-character lowercase commit hash. A pin stays cached until restart. Dev builds without a pin use the bundled catalogue.

The server accepts at most 128 entries and 128 KiB per remote index, rejects redirects and times out after eight seconds. Invalid entries are skipped at runtime. If the entire feed fails, Setup uses the bundled entries and can retry after one minute. Existing services remain in Installed and tools remain in Toolchains even if catalogue metadata disappears. If a recipe disappears or its flags no longer match the saved command, Setup uses the full service editor to preserve custom settings.

## Check upgrades and rollback

Run `scripts/plugins-upgrade.sh BASELINE_IMAGE CANDIDATE_IMAGE` with two locally built images on a Docker host. Use a pre-Plugins baseline that already supports managed services and Vault. The script uses fresh volumes, installs Tailscale disabled and registers a loopback service with a disposable Vault credential. The candidate and rollback boots run offline. The script checks configuration, startup, package identity and credential use, then removes its containers and volumes. It never signs into a tailnet.
