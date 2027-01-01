# Create and test a system plugin

Work from the directory containing plugins/ and scripts/. Node 24+ is sufficient for the offline preview. The examples use a public Mise registry tool. Never put credentials, downloaded binaries or generated screenshots in a plugin folder.

## Add a command in five steps

1. Choose an existing Mise registry ID. For example, run `mise registry kubectl` and inspect its source. Check whether the command is already built into the image or managed by another Setup page.
2. Run `node plugins/author.mjs new kubectl`. This refuses an existing folder. Edit plugins/kubectl/plugin.json. Keep the name short and describe the actual task.

       {
         "schema": 1,
         "name": "kubectl",
         "adapter": "tool",
         "tool": "kubectl",
         "description": "Inspect Kubernetes resources using your existing cluster credentials."
       }

3. Run these checks. The first command regenerates docker/setup/system-plugins.json. The second detects stale output.

       node plugins/author.mjs build
       node plugins/author.mjs check
       node --test tests/system-plugins.test.mjs

4. Test in the local preview with `node scripts/console-preview.mjs`. Open http://127.0.0.1:23785/__setup/#services/available and search for your tool. Check Install → cancel, then Install → confirm. Check Installed, reopen Discover, and verify the duplicate disappeared. Check mobile width and keyboard navigation. Refresh after editing JSON. The browser fixture does not prove that a package exists.
5. With Mise installed, run `node plugins/verify-tool.mjs kubectl` to verify the registry and resolve a release. Inspect the source before running `node plugins/verify-tool.mjs kubectl --download`. This invokes the real Mise installer and removes its temporary store afterwards. It does not activate the tool in your normal config. Temporary storage is not an execution sandbox. Test unfamiliar packages in a disposable container. Verify the command itself on each supported architecture before submission.

For the optional Chromium regression suite, install Playwright in a separate development directory. Set NODE_PATH to its node_modules and CHROME_PATH to a Chromium executable, then run `node scripts/system-plugins-ui-audit.mjs`. The suite launches its own local server, exercises all eight starter flows, checks an edited port and saves screenshots in /tmp/system-plugin-screenshots/. Set PLUGIN_SHOTS to change that directory.

## Manifest rules

| Field | Meaning |
| --- | --- |
| Folder ID | Lowercase letter followed by up to 36 lowercase letters, digits or hyphens. Stable after publication. |
| schema | Numeric 1 |
| name and description | Nonempty strings of at most 160 characters each |
| adapter | tool, managed, preview or smtp |
| tool | Registry ID matching the folder exactly. Only for tool entries. |
| ports | Required only for preview and smtp. Each key contains a label up to 60 characters and a distinct integer default from 1024 through 65535. |

Tools are the no-code extension point. Existing managed IDs are openssh, cloudflared and tailscale. Folder preview uses http-preview with port. Mailpit uses mailpit with port and smtp. These IDs are reserved. Install scripts, custom URLs, JavaScript, HTML fields and arbitrary startup commands are rejected.

## Add a new service with settings

Start with the smallest useful settings. See mailpit/plugin.json and http-preview/plugin.json. A new service kind requires an adapter change and review in addition to a manifest.

1. Declare the adapter and permitted IDs in docker/setup/system-plugins.mjs. Validate exact field names, bounds, defaults and cross-field conflicts. Add positive and negative tests.
2. In docker/setup/client/system-plugins.js, add a category and icon. Map the installed resource to a stable ID. Reopen existing values when editing. Keep editable inputs separate from the saved configuration until confirmation.
3. Use the existing service planner. Construct literal argument arrays, pin the installed tool version, bind to loopback, declare matching endpoints, and provide a health check. Pass the existing revision on edits. Keep privileged operations in the existing managed adapters. Use Vault references for secrets.
4. Test missing dependencies, disabled startup, cancellation, port conflicts, edits, restart, uninstall and reinstall. Test actual operation in a disposable container. Never publish ports by default.

## Review and GitHub distribution

Submit the manifest folder, regenerated docker/setup/system-plugins.json and any required adapter changes with test evidence. Document executable provenance, storage, network exposure, uninstall behavior and architecture support. A reviewer can test a checkout without publishing it first. Use a separate public catalogue repository if desired. Only docker/setup/system-plugins.json is needed there.

After the reviewed index exists on GitHub, run

    node scripts/console-preview.mjs --github OWNER/REPO@FULL_COMMIT_SHA

Replace the argument with the public repository and its 40-character commit SHA. This mode fetches the index from raw.githubusercontent.com on the server. It never sends Setup credentials, follows redirects or uses local folders as a silent fallback. The loader limits responses to 128 KiB and 128 entries, times out after eight seconds and caches a valid response in memory. Restart with a new pin to update it. The preview reports an error with Retry if the GitHub request fails. Local preview mode reads plugin folders directly. Neither mode publishes changes.

## Test the actual image

Build the project using the [repository instructions](../README.md) after regenerating the index. Launch a disposable instance with a fresh home and workspace. A local dev build uses the bundled index. To test a reviewed public index, pass `-e T3_PLUGIN_CATALOGUE=OWNER/REPO@FULL_COMMIT_SHA` when starting the container. Open **Setup → System → Plugins → Discover**. Install, check the command in a new terminal or open the service in Ports, restart the container and verify the saved settings. Remove the service before removing a tool it uses in Toolchains.

Branch images request their build commit from dizys/t3code-docker. Release images use the matching vX.Y.Z tag. An explicit commit pin takes precedence. If the request or validation fails, Setup shows the bundled catalogue and can retry after one minute. On successful fetch, restart Setup to clear the in-memory cache. Only public metadata is fetched from GitHub. Software is installed through the existing service or Toolchains flow after confirmation.
