# Maintaining native T3 patches

Container and Setup behavior is maintained locally in this repository's native
source patch set. The image and its Stable/Nightly updater consume the same
patched distribution.

Register a source patch in `docker/runtime/patches/index.mjs`. Each patch declares
the files it changes and applies bounded, unambiguous source edits. The registry
and patch contents determine the build's SHA-256 revision. Increment the
registry's `BUILD_REVISION` when changing the compiler or packaging contract so
existing immutable artifacts cannot be reused. Upstream source drift fails the
build before a runtime can be published.

The builder checks out the exact upstream release tag and verifies the matching
official CLI archive. It compiles the patched server and web client, keeping that
archive's native modules and resource monitor. Its manifest records the patch
revision, upstream source commit and original archive checksum. Compiler
dependencies remain outside the final image.

The build also records the exact tag's service launcher IPC protocol. Stable
and retained artifacts use protocol 3; current Nightly sources require protocol
4. The supervisor reads this metadata for every start and trial, including a
return to an older runtime. The prepared/committed handshake is unchanged;
container selection writes remain coordinated by the supervisor, and native
service-manager update requests remain directed to Setup. Unknown protocols
fail before compilation or launch. The same-version smoke gives the matching
official archive this source-derived protocol without modifying its executable.

The Setup palette patch adds an authenticated command provider to the native
client's action list, before its normal ranking and virtualization. The image's
bridge supplies validated command metadata and resolves selected IDs; T3 owns
the rows, selection, scrolling, dismissal and Settings navigation. Root browsing
shows one Open setup entry, while searches include individual destinations.
The client source is included in the patch revision, and builds require the
provider to be present in the compiled client. Retained clients from older
patched runtimes keep their legacy bridge results until a new patched runtime
is selected; this does not change their native version or preferences on its own.

The gateway context patch accepts the reviewed Stable and Nightly Claude
settings initializers. It applies gateway model limits before upstream merges
model-alias and tool-search overrides, preserving their precedence and settings
file paths. Unknown, duplicate or ambiguous initializers fail the build and
require source review.

The OpenCode workspace patch waits for the native skill and command config
plugins to become active before caching discovery results. Built-in commands can
arrive before local skills, so their presence does not establish readiness. The
wait is bounded at ten seconds; failures leave the inventory retryable instead
of caching partial results. Warm and genuinely empty workspaces use the same
native readiness signal.
Current Nightly workspace paths retain upstream's resolved directory. A loaded
location and built-in commands still cannot bypass the config plugin check.

The agent resources patch loads Cursor's global instruction directory as an
additional local SDK workspace. It preserves the primary project, existing
workspace roots, setting sources and system prompt. Antigravity links global
instruction files and modular rules into each private `GEMINI_HOME`, alongside
upstream's skill links. Authentication, hooks and other profile settings stay
private. MCP configuration is copied into an owner-only snapshot: disabled
servers are omitted and `serverUrl` is also written as `url` for older ACP
loaders. T3 0.1.14 links the raw `config/mcp_config.json` itself, and
Antigravity 1.5.25 still connects to servers marked `disabled`, so the patch
removes that file from upstream's link list. The bridge replaces upstream's raw
link left by an earlier start, and the CLI's 0-byte placeholder; it moves the
placeholder aside and checks it again first, so an editor's save that replaces
it meanwhile is reported, not overwritten. Content-addressed snapshots identify
bridge-owned files across starts; a snapshot over 1 MiB is refused rather than
written. Manual or private conflicts remain untouched and fail with their path,
which reaches the session error. Concurrent profile setup is serialized.
Removing the global source removes the bridge's matching snapshot and any link
to the missing file. Changes apply when a session starts.

The container updates patch tells clients that Setup installs T3 Code here.
T3 advertises self-update for any launcher-managed server, but the supervisor
refuses every native update request, so clients offered an update that always
failed. The patch reads the system policy through a built-in managed policy
that turns updates off, named "T3 Code Docker" with a link to the update docs.
An administrator's policy keeps its own organization and settings, with only
`limits.updates.mode` forced to `off`. Only the system policy path is changed;
a dev build's `T3CODE_DEV_MANAGED_POLICY_PATH` override is read as upstream
reads it. `t3 policy show` names the system path as the built-in policy's
source even when no file exists there. If the built-in
policy no longer decodes, the server starts unmanaged rather than refusing to
start; the native project smoke checks the reported policy so that case fails
CI instead.

The container approvals patch lets `t3-vault` ask before it uses a credential
marked **Ask before use**. It adds one server module, which listens on
`$T3_RUN_DIR/approvals.sock`, an owner-only Unix socket, and never on the network.
The module records a normal approval request in the calling thread, so existing
clients show their own card and no client code changes. Shells name their thread
with `T3CODE_THREAD_ID`. OpenCode 1 runs one server per thread, which the patch
gives that variable. OpenCode 2 and Cursor share a process between
threads, so their shells only know their session, which T3 maps to a thread. A subagent without a run of its own asks in its parent thread. "Allow in
this thread" is read back from the thread's answered requests, which name the
credential and its revision. A command that stopped waiting gets its card back only
if its `operation` matches, a hash of everything about it including what the card
leaves out, and one yes allows one command. `RuntimeRequestService` skips delivery for these
requests, since no agent session is waiting for them. Cards close when their run
ends. Clients that restart or lose the socket get no answer, which `t3-vault`
treats as a refusal. Builds strip types without checking them, so the patch also
requires the upstream names its module calls, and
`scripts/vault-approval-smoke.mjs` runs it against the built server.

Linux ARM64 runners use upstream's native `build-exe` command without a
cross-build target, retaining its SEA injection workaround for 16/64 KiB page
kernels. The builder reads that path's `dist-exe/t3` output; explicit targets
use the platform-named output. Keep the build Node version aligned with the
upstream release's declared version for native ARM64 compilation. CI reads
`engines.node` from each exact upstream tag's `package.json` and selects that
version's official Node builder image for both architectures. Stable and
Nightly can therefore use different build Node versions. Missing or non-exact
declarations stop the plan before builds start. A local Docker build of another
T3 release must set `T3_BUILD_NODE_IMAGE` to its declared Node version as well
as setting `T3_VERSION`; the default builder remains aligned with the bundled
Stable release. This changes the compiler image only. The container's runtime
Node version and user-managed toolchains keep their existing configuration.

Compilation loads the exact tag's checked-in `.env.example`, allowing only the
four public Clerk and relay settings that enable T3 Connect. It excludes local
environment files and operator build overrides. These public defaults require
no private upstream credentials. Native checks exercise `connect status --json`
and compare Connect/relay discovery before and after an integration trial.

CI builds and tests Linux AMD64 and ARM64. The native project smoke starts the
actual binary in a disposable home, reads the same project-root metadata clients
use, creates repositories through the native API, exercises name collisions and
checks that existing projects retain their files and paths. A real same-version
trial checks activation of the patched binary, reconnects the original session,
compares the environment identity, and creates another project in the workspace.
Image jobs reuse the tested runtime artifact. The image update smoke stages the
tested Nightly without selecting or restarting a production runtime.

The **patched T3 runtime** workflow schedules an hourly check.
GitHub can delay or drop scheduled runs. Checks skip a release only when its
exact patch build exists and both the patch-specific and shared channels
already serve that version or newer. A partial publication is retried.
Image builds and manual runs still build and test every requested release.
To dispatch an exact older release when an installation pins that version:

```sh
gh workflow run native-runtime.yml -f version=0.1.2 -f publish=true
```

Publication uses OCI artifacts in the existing public GHCR package. Exact
version tags include the patch revision; channel aliases advance only after
both architectures pass. Runtime artifacts are consumed by Setup. Users keep
pulling the normal `core` and `browser` images. Internal runtime builds do not
add entries to the product's GitHub release history.

Source and test jobs have read-only permissions. A separate publishing job has
package write access and never executes the native binary. Public downloads use
anonymous pull tokens, verify the manifest and archive digest chain, and require
the expected patch revision. User GitHub credentials are unnecessary.

Legacy selected binaries remain usable. A patched build of the same upstream
version installs into a separate cache variant, then follows the normal trial,
device validation, SQLite snapshot and rollback process. Cleanup protects the
active build, its predecessor and each channel's known target.

For a local native build, use Node 26 or newer and Corepack:

```sh
node scripts/build-t3-runtime.mjs 0.1.2 arm64 /tmp/t3-patched-runtime
node scripts/t3-projects-smoke.mjs /tmp/t3-patched-runtime/t3
node scripts/t3-integration-smoke.mjs /tmp/t3-patched-runtime/t3
```

With the existing Playwright installation and `CHROME_PATH`, setting
`T3_PROJECTS_UI_OUTPUT=/tmp/t3-projects-ui` on the project smoke also verifies
the actual client's New project flow on desktop and phone in light and dark.
It captures the destination shown in the command palette and creates projects
through that UI. All sessions, repositories and servers belong to disposable
homes; screenshots contain only synthetic test data.

`node scripts/native-publish-smoke.mjs` checks the real ORAS publication format
against a local OCI layout, including both architectures and channel ordering.
It requires ORAS 1.3.6 and performs no network writes.
