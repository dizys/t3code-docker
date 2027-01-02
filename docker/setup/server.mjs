// Setup service: everything you need before T3 Code's own UI can take over.
//
// T3 Code's welcome wizard handles agent sign-in and project import perfectly
// well - but only once you have reached it, and reaching it needs a pairing
// link. Minting one otherwise means a shell in the container, which a hosting
// panel makes awkward. This serves that one step over HTTP, on its own port,
// gated by a key you set as an environment variable when creating the
// container.
//
// Deliberately dependency-free: Node's http, plus `t3` and `qrencode` from the
// image.
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { timingSafeEqual, randomBytes, createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip as gzipCallback, zstdCompress, constants as zlib } from "node:zlib";
import { readFileSync, writeFileSync, existsSync, rmSync, statSync, openSync, closeSync, fstatSync, constants } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {
  withTimeout,
  createProviderCache,
  createHarnessCache,
  createListCache,
  createTtlCache,
} from "./cache.mjs";
import { loadAssets, renderConsole, renderConsoleBytes, renderUnlock, contentSecurityPolicy } from "./page.mjs";
import { DEFAULT_LOCALE, LOCALES, i18nGlobals, requestLocale } from "./i18n.mjs";
import { parseListeners, processLabel, looksLikeDatabase } from "./ports.mjs";
import { createArtifactAuto } from "./files/artifact-auto.mjs";
import { createArtifactService } from "./files/artifacts.mjs";
import { createFilesService, FILES_ROUTES, FILES_POST_ROUTES, filesFailure } from "./files.mjs";
import { createHoldControl } from './files/hold.mjs';
import { createLatestCache } from "./latest.mjs";
import { createT3Api } from "./t3-api.mjs";
import { antigravityCodePrompt, createAntigravity } from "./antigravity.mjs";
import { createT3Sessions } from "./t3-session.mjs";
import { createDeviceLabels } from "./device-labels.mjs";
import * as Context from "./context.mjs";
import { createOpenCodeAuth } from "./opencode-auth.mjs";
import { createPiAuth, PI_KEY_PROVIDERS, piProviderName } from "./pi-auth.mjs";
import { createPluginsService } from "./plugins.mjs";
import { createSkillsService } from "./skills.mjs";
import { checkSkills, installSkills } from "./skills/scheduled.mjs";
import { createMcpService } from "./mcp.mjs";
import { createGatewayService, gatewayFailure, GATEWAY_READS, GATEWAY_ROUTES } from "./gateways.mjs";
import { catalogEntry } from "./gateways/directory.mjs";
import { createGatewayProcesses } from "./gateways/processes.mjs";
import { createGatewayT3 } from "./gateways/t3.mjs";
import { createGatewayVault } from "./gateways/vault.mjs";
import { createSessionStore, TERMINAL_STATES } from "./signin-sessions.mjs";
import { clientAddress, trustsProxyHeaders } from "./client-address.mjs";
import { cookieValue, forwardedHost, forwardedPrefix, forwardedProto, isSameOriginRequest } from "./request-auth.mjs";
import { createKeyThrottle } from "./key-throttle.mjs";
import { newKey, readKeyFile, validKey, writeKeyFile } from "./setup-key.mjs";
import { createCredentialStore, credentialFailure, CredentialError, credentialDirectory } from "./credentials.mjs";
import { createCredentialsService, CREDENTIAL_ROUTES } from "./credentials/service.mjs";
import { installVaultSkill } from "./credentials/skill.mjs";
import { createCredentialUsage } from "./credentials/usage.mjs";
import { connectState, createConnectPreferences, jsonFrom, parseLinkOutput } from "./connect.mjs";
import {
  checkReaches, clearSaved, parsePublicUrl, platformUrl, readSaved, resolvePublicUrl, writeSaved,
} from "./public-url.mjs";
import * as AutoUpdate from "./auto-update.mjs";
import { createServicesAPI, SERVICE_ROUTES } from "./services.mjs";
import { createPluginCatalogue } from "./system-plugins.mjs";

const run = promisify(execFile);
const gzip = promisify(gzipCallback);
const zstd = promisify(zstdCompress);

// Tool binaries run here by absolute path, resolved once at startup: a PATH
// containing t3-writable directories must not decide what `qrencode` means on
// every call. Fixed image locations win; one PATH lookup frozen at boot is the
// fallback, and a missing tool keeps its fixed path so the call fails loudly.
const BOOT_PATH = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
const resolveTool = (name, candidates = []) => {
  for (const candidate of candidates) {
    try { if (existsSync(candidate)) return candidate; } catch { /* keep looking */ }
  }
  for (const dir of BOOT_PATH) {
    const full = path.join(dir, name);
    try { if (existsSync(full)) return full; } catch { /* keep looking */ }
  }
  return candidates[0] ?? `/usr/bin/${name}`;
};
const QRENCODE = resolveTool("qrencode", ["/usr/bin/qrencode"]);
const SS = resolveTool("ss", ["/usr/bin/ss", "/bin/ss"]);
const SCRIPT = resolveTool("script", ["/usr/bin/script", "/bin/script"]);

// Every stylesheet and script the page inlines, read verbatim once: see the
// note at the top of app.js for what embedding them in template literals cost.
// A file that could not be inlined safely stops the service here, loudly,
// rather than shipping a page whose script ends early.
const ASSETS = loadAssets();

const PORT = Number(process.env.T3_SETUP_PORT ?? 3774);
const T3_PORT = process.env.T3CODE_PORT ?? "3773";
const COOKIE = "t3setup";
// Lets a single public hostname route a path prefix here instead of needing a
// second subdomain: e.g. Cloudflare Tunnel sending /__setup* to this port.
const BASE_PATH = (process.env.T3_SETUP_BASE_PATH ?? "").replace(/\/+$/, "");
// The one-port router in front of T3 Code and this page (docker/router), when
// T3_SINGLE_PORT asks for it. The entrypoint has already refused a value it
// could not serve, so anything here is a port.
const SINGLE_PORT = Number(process.env.T3_SINGLE_PORT) || null;
// Where the router puts this page, as it normalises T3_SETUP_BASE_PATH.
const SINGLE_PREFIX = BASE_PATH ? (BASE_PATH.startsWith("/") ? BASE_PATH : `/${BASE_PATH}`) : "/__setup";
// Where T3 Code keeps its state; the volume a user mounts is the home around it.
const STATE_DIR = process.env.T3CODE_HOME || `${process.env.HOME || "/home/t3"}/.t3`;
const credentialStore = createCredentialStore();
const VOLUME = process.env.HOME || STATE_DIR.replace(/\/\.t3\/?$/, "") || STATE_DIR;
const WORKSPACE = process.env.T3_WORKSPACE || "/workspace";
// The setup key and where it came from (setup-key.mjs): "env" for
// T3_SETUP_KEY, "volume" for one kept on the state volume, "boot" for one the
// volume could not keep. A kept key is read from the volume rather than the
// environment, so one replaced from this page outlives this process's own
// restarts, which inherit the key the container started with.
const keySourceOf = (source) => (source === "env" || source === "boot" ? source : source ? "volume" : "env");
let KEY_SOURCE = keySourceOf(process.env.T3_SETUP_KEY_SOURCE);
const envKey = String(process.env.T3_SETUP_KEY ?? "").trim();
let KEY = (KEY_SOURCE === "volume" && readKeyFile(STATE_DIR)) || (validKey(envKey) ? envKey : "");
// Keep the credential in this process's auth state, never in the environment
// inherited by sign-in commands, installers or other helpers Setup launches.
delete process.env.T3_SETUP_KEY;
delete process.env.T3_SETUP_KEY_SOURCE;

// Where pairing links point: T3_PUBLIC_URL, else the address saved from this
// page, else the hosting platform's (public-url.mjs). Read on every use, so a
// change from this page, or from another process, applies at once.
const publicUrl = () => resolvePublicUrl({ env: process.env, saved: readSaved(STATE_DIR) });

if (!KEY) {
  console.error("[setup] T3_SETUP_KEY is empty; refusing to start");
  process.exit(1);
}

// Short keys stay allowed: the operator chose it. But say so loudly, here
// and to authenticated operators: use a longer key on reachable ports.
const SHORT_KEY_CHARS = 16;
const shortKey = KEY.length < SHORT_KEY_CHARS;
if (shortKey) {
  console.warn(`[setup] WARNING: the setup key is short (${KEY.length} chars, under ${SHORT_KEY_CHARS}); it is brute-forceable if this port is reachable. Set a longer T3_SETUP_KEY.`);
}

/** Constant-time compare that tolerates length differences. */
const keyMatches = (candidate) => {
  const a = Buffer.from(String(candidate ?? ""));
  const b = Buffer.from(KEY);
  if (a.length !== b.length) {
    // Still burn a comparison so failures cost the same either way.
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
};

const keyGuesses = createKeyThrottle({ matches: keyMatches });

// Bounded like the agent probes are. Without a timeout a single stuck
// subcommand - a locked state database during an upgrade, an agent CLI waiting
// on something - hangs /status forever, and the whole console sits on
// skeletons with no way to tell why.
const T3_TIMEOUT_MS = 15_000;
// T3 Code is image infrastructure: launch it by absolute path through the
// immutable launcher rather than resolving `t3` through PATH. Anything on PATH
// - a project shim, a mise shim - would otherwise be able to answer.
const T3_LAUNCHER = process.env.T3_INFRA_LAUNCHER || "/usr/local/bin/t3-admin";
const t3InFlight = new Set();
const runtimeModule = await import(process.env.T3_RUNTIME_MODULE || (existsSync("/opt/t3-runtime/manager.mjs")
  ? "/opt/t3-runtime/manager.mjs" : new URL("../runtime/manager.mjs", import.meta.url).href));
const runtimeManager = runtimeModule.createRuntimeManager({
  supervised: () => {
    return runtimeModule.supervisedChild(RUN_DIR, t3Pid());
  },
  restart: async () => {
    // The durable stopping phase blocks new CLI work. Let calls which already
    // opened SQLite finish before the supervisor snapshots either store.
    await Promise.allSettled([...t3InFlight]);
    const result = restartT3("to apply a T3 Code update");
    if (!result.body.ok) throw new Error(result.body.error);
  },
  onEvent: (...args) => recordEvent(...args),
});
const runtimeOperation = () => {
  try { return JSON.parse(readFileSync(runtimeManager.paths.operation, "utf8")); } catch { return null; }
};
const t3 = async (args) => {
  if (runtimeModule.databaseBusy(runtimeOperation())) throw new Error("T3 Code is applying an update. Its data will be readable again after startup.");
  const call = run(T3_LAUNCHER, args, {
    env: process.env,
    maxBuffer: 4 * 1024 * 1024,
    timeout: T3_TIMEOUT_MS,
  });
  t3InFlight.add(call);
  return call.finally(() => t3InFlight.delete(call));
};

// T3 Code's own API, for what only T3 can do: install Google's Antigravity
// runtime (T3 pins and checks it) and sign it in. The console holds a bearer
// session of its own for it, issued through the same launcher; it is not a
// device, so the Devices page and its "paired" events leave it out.
const CONSOLE_SUBJECT = "t3-setup-console";
const t3Api = createT3Api({
  url: `ws://127.0.0.1:${T3_PORT}/ws`,
  issueSession: async () => {
    const { stdout } = await t3(["auth", "session", "issue", "--ttl", "4h", "--label", "Setup console", "--subject", CONSOLE_SUBJECT, "--json"]);
    const start = stdout.indexOf("{");
    if (start < 0) throw new Error("t3 auth session issue printed no session");
    return JSON.parse(stdout.slice(start));
  },
  revokeSession: (sessionId) => t3(["auth", "session", "revoke", String(sessionId)]),
});
const antigravity = createAntigravity({ api: t3Api });
const connectPreferences = createConnectPreferences({ request: (path, body) => t3Api.http(path, body) });
const T3_AGENT_IDS = new Set(["antigravity"]);
const isConsoleSession = (session) => session?.subject === CONSOLE_SUBJECT;
const deviceLabels = createDeviceLabels({
  stateDir: STATE_DIR,
  listSessions: () => listJson(["auth", "session", "list", "--json"]),
  isDevice: (session) => !isConsoleSession(session),
});

// A browser signed in to T3 Code with terminal access may use the console
// without the key: see t3-session.mjs for why that grants nothing new.
// T3_SETUP_ACCEPT_T3_SESSIONS=0 asks every browser for the key again.
const ACCEPT_T3_SESSIONS = !/^(0|false|no|off)$/i.test(String(process.env.T3_SETUP_ACCEPT_T3_SESSIONS ?? "").trim());
const t3Sessions = createT3Sessions({ baseUrl: `http://127.0.0.1:${T3_PORT}` });
const serviceSessions = createT3Sessions({ baseUrl: `http://127.0.0.1:${T3_PORT}`, ttlMs: 0, missTtlMs: 0, requiredScopes: ["terminal:operate", "environment:maintain"] });
const servicesAPI = createServicesAPI();
const pluginCatalogue = createPluginCatalogue({ pin: process.env.T3_PLUGIN_CATALOGUE, imageVersion: process.env.T3_IMAGE_VERSION });

// The page's own view model, run here once so that the count T3 Code's
// settings show beside Setup is the one the console's own badges add up to.
// One per language a request asks for, since its page titles are text.
const presentations = new Map();
const presentationFor = (locale = DEFAULT_LOCALE) => {
  if (!presentations.has(locale)) {
    // ui.js registers DOM behavior only after loading. The server evaluates its
    // source icon table once, without creating a DOM or running those handlers.
    const context = vm.createContext({ URL, window: {}, document: { readyState: "loading", addEventListener() {} }, navigator: {}, ...i18nGlobals(locale) });
    for (const path of ["client/i18n.js", "client/routes.js", "client/model.js", "design/ui.js"]) {
      const { code } = ASSETS.console.find((script) => script.path === path);
      vm.runInContext(code, context, { filename: path });
    }
    const presentation = vm.runInContext("({ model: T3Model, routes: T3Routes, icons: window.T3C.icons, i18n: T3I18n })", context);
    presentation.navIcons = presentation.model.navIcons(presentation.icons);
    presentation.palette = presentation.routes.paletteEntries();
    presentations.set(locale, presentation);
  }
  return presentations.get(locale);
};
const Presentation = presentationFor();
const Model = Presentation.model;

const health = async () => {
  try {
    const res = await fetch(
      `http://127.0.0.1:${T3_PORT}/.well-known/t3/environment`,
      { signal: AbortSignal.timeout(3000) },
    );
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    const body = await res.json();
    return { ok: true, version: body.serverVersion, label: body.label, environmentId: body.environmentId ?? null };
  } catch (error) {
    return { ok: false, detail: String(error?.message ?? error) };
  }
};

// --- managed harnesses ------------------------------------------------------
//
// One harness-management module owns exact-version install, state, locking and
// executable resolution for the five supported harnesses. The setup console
// and the `t3-harness` CLI
// are both thin surfaces over it, so they report identical selections and
// errors - no PATH workaround, no second installer.
//
// In the image the module lives at /opt/t3-harness/index.mjs (Dockerfile).
// In a checkout it lives at docker/harness/index.mjs. T3_HARNESS_MODULE
// overrides both, which is what the container tests use to pin the source.
const HARNESS_CANDIDATES = [
  process.env.T3_HARNESS_MODULE,
  "/opt/t3-harness/index.mjs",
  new URL("../harness/index.mjs", import.meta.url).href,
  new URL("../../docker/harness/index.mjs", import.meta.url).href,
].filter(Boolean);
const PROVIDER_CANDIDATES = [
  process.env.T3_PROVIDER_MODULE,
  "/opt/t3-provider/index.mjs",
  new URL("../provider-integration/index.mjs", import.meta.url).href,
  new URL("../../docker/provider-integration/index.mjs", import.meta.url).href,
].filter(Boolean);

let harnessManager = null;
let harnessModule = null;
async function loadHarness() {
  if (harnessManager) return harnessManager;
  let lastError = null;
  for (const candidate of HARNESS_CANDIDATES) {
    try {
      const module = await import(candidate);
      if (typeof module?.createHarnessManager !== "function") continue;
      harnessModule = module;
      harnessManager = module.createHarnessManager();
      return harnessManager;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `harness manager unavailable: ${String(lastError?.message ?? lastError ?? "not found")}`,
  );
}

async function loadProviderIntegration() {
  let lastError = null;
  for (const candidate of PROVIDER_CANDIDATES) {
    try {
      const module = await import(candidate);
      if (typeof module?.createProviderIntegration !== "function") continue;
      return module;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `provider integration unavailable: ${String(lastError?.message ?? lastError ?? "not found")}`,
  );
}

// After Install/Update/Uninstall, T3 must pick up the new `binaryPath`
// selection. T3 watches its settings file live, so one `sync()` reaches a
// running server without a restart. This is the notification interface -
// never a second settings writer.
const syncManagedProviders = async () => {
  const harness = await loadHarness();
  const { createProviderIntegration } = await loadProviderIntegration();
  const integration = createProviderIntegration({ harness });
  return integration.sync();
};

// Probing spawns a process per agent, so the manager caches sign-in verdicts
// briefly (10s per executable+version). A sign-in that changes credentials
// must clear that verdict, or the panel shows a stale answer after acting.
const forgetSignInState = (id) => {
  try {
    harnessManager?.invalidateAuth?.(id);
  } catch { /* a missing manager has nothing cached */ }
};

// The explicit credential writes (an API key, OpenCode's file) also drop the
// server's warm harness snapshot and refresh it before answering, so the very
// next poll cannot serve facts gathered before the credential existed. The
// probe flush happens first, or the refresh could read its own stale verdict.
// The refresh keeps the poll budget: if probes stall, it lands in the
// background and the next poll picks it up.
const refreshSignInState = async (id) => {
  forgetSignInState(id);
  try {
    await harnessCache.invalidate();
  } catch { /* the next poll still refreshes on its own */ }
};

// "Use in T3 Code" on a row. The switch is pointless without a sign-in to switch
// to, so the CLI is asked now rather than trusting what the page last showed.
const useCliSignIn = async (id) => {
  const name = AGENTS[id]?.name;
  if (!name) throw new Error(`Unknown agent: ${id}`);
  const harness = await loadHarness();
  forgetSignInState(id);
  const facts = await harness.resolve(id, { authenticate: true });
  if (facts?.authenticated !== true) {
    // The page showed a sign-in that isn't there any more.
    await refreshSignInState(id);
    throw new Error(`Sign in to ${name} first. T3 Code has no sign-in to use yet.`);
  }
  const { createProviderIntegration } = await loadProviderIntegration();
  const report = await createProviderIntegration({ harness }).useCliSignIn(id);
  if (!report.ok) throw new Error(`T3 Code's settings could not be changed: ${String(report.error ?? report.code).slice(0, 200)}`);
  await refreshSignInState(id);
  if (report.changed) recordEvent("signin.ok", `T3 Code now uses this server's ${name} sign-in`);
  return {
    ok: true,
    changed: report.changed,
    ...(report.sync?.ok === false ? { warning: `T3 Code will run the ${name} installed here after the next restart.` } : {}),
  };
};

// Last definite sign-in answer per agent. Five CLIs probed at once contend
// for the box, and the slowest two - Claude and Cursor - can miss a deadline
// even though each takes well under it alone. A missed deadline is not news
// about anyone's credentials, so it must not turn a known "Not signed in"
// into "not readable".
const lastKnown = new Map();
const stableAuth = (id, value, identity) => {
  // Muse's null is a real state after credentials are saved, rather than a
  // missed probe. Retaining its earlier false would keep it signed out forever.
  if (id === "muse") return value;
  const prior = lastKnown.get(id);
  if (prior && prior.identity !== identity) lastKnown.delete(id);
  if (typeof value !== "boolean") return lastKnown.get(id)?.value ?? null;
  lastKnown.set(id, { identity, value });
  return value;
};

// The Agents card shape. `installed`/`signedIn` keep their historical names
// so older clients keep working; the managed facts alongside them are what
// the card actually renders: exact versions, runnable state, the operation in
// flight, and the failure that stopped the last one. Auth comes from the manager's bounded probe of
// the managed executable - never from a PATH search.
const toPublicHarness = (facts) => {
  const authMethod = authMethodOf(facts);
  const identity = JSON.stringify([facts.installed, facts.executable,
    facts.installedVersion ?? facts.recordedVersion, facts.credentials?.present, authMethod]);
  return {
    id: facts.id,
    name: facts.name,
    installed: facts.installed,
    runnable: facts.runnable,
    signedIn: stableAuth(facts.id, facts.authenticated, identity),
    version: facts.installedVersion ?? facts.recordedVersion ?? null,
    installedVersion: facts.installedVersion,
    recordedVersion: facts.recordedVersion,
    verifiedVersion: facts.verifiedVersion ?? null,
    configuredVersion: facts.configuredVersion ?? null,
    executable: facts.executable,
    configured: facts.configured,
    minimumVersion: facts.minimumVersion ?? null,
    minimumSatisfied: facts.minimumSatisfied ?? null,
    supported: facts.supported,
    failed: facts.failed,
    failure: facts.failure,
    operation: facts.operation,
    operationState: facts.operationState,
    inProgress: facts.inProgress,
    managedVersions: facts.managedVersions ?? [],
    credentialsPresent: facts.credentials?.present ?? false,
    canSignIn: Boolean(AGENTS[facts.id]?.signin),
    canSetKey: Boolean(AGENTS[facts.id]?.apiKey),
    keyKind: AGENTS[facts.id]?.apiKey?.kind ?? null,
    authMethod,
  };
};

// How an agent is signed in, where that can be told without asking it: a key
// in the environment, or Codex's stored API key against its browser sign-in.
// Null means "the agent's usual way", which the page already knows how to say.
const authMethodOf = (facts) => {
  if ((facts.credentials?.env ?? []).length) return "env";
  if (facts.id !== "codex" || !facts.credentials?.present) return null;
  try {
    const home = process.env.CODEX_HOME || `${process.env.HOME}/.codex`;
    const auth = JSON.parse(readFileSync(`${home}/auth.json`, "utf8"));
    if (auth?.OPENAI_API_KEY) return "apikey";
    if (auth?.tokens) return "oauth";
  } catch { /* unreadable: say nothing */ }
  return null;
};

// --- recent events ----------------------------------------------------------
//
// The last few things worth knowing since this service started, newest first,
// for the Overview's Recent list. Everything here already passes through this
// process - a device appearing in the session list, a tunnel opening, an
// operation finishing - so nothing is polled for it. Memory only: a restart
// starts the list again, which the page says ("since the setup service started").
const EVENT_LIMIT = 20;
const events = [];
const recordEvent = (kind, text, detail = null) => {
  events.unshift({ at: Date.now(), kind, text, ...(detail ? { detail } : {}) });
  if (events.length > EVENT_LIMIT) events.length = EVENT_LIMIT;
};

// --- smart auto-update -------------------------------------------------------
//
// Opt-in background updates for providers, toolchains and T3 Code. The policy lives on
// the state volume (`setup/auto-update.json`); the last check/run times live
// beside it.
// Agent turns are invisible here. Client interaction and lifecycle work
// are the signals available to the scheduler.
let autoPolicy = AutoUpdate.normalizePolicy(null);
let autoState = { lastProviderCheckAt: null, lastToolchainCheckAt: null, lastSkillsCheckAt: null, lastProviderAttemptAt: null, lastToolchainAttemptAt: null, lastSkillsAttemptAt: null, lastT3CheckAt: null, lastProviderRunAt: null, lastToolchainRunAt: null, lastSkillsRunAt: null, lastT3RunAt: null, lastResult: null };
let lastActivityAt = Date.now();
let autoTickRunning = false;
const noteActivity = () => { lastActivityAt = Date.now(); };
try {
  const { readFile } = await import("node:fs/promises");
  autoPolicy = await AutoUpdate.readPolicy({ readFile }, STATE_DIR);
  autoState = await AutoUpdate.readUpdateState({ readFile }, STATE_DIR);
} catch { /* defaults stand */ }
const autoBusyReason = async () => {
  const runtimeSeen = runtimeOperation?.() ?? null;
  const setup = await loadHarness().then((manager) => harnessModule.readPreinstall({ stateDir: manager.paths.stateDir })).catch(() => null);
  return AutoUpdate.busyReason({
    lifecycleActive: Boolean(active) || [...operations.values()].some((op) => op.state === "running"),
    lifecycleQueued: queue.length,
    runtimeBusy: Boolean(runtimeSeen && runtimeModule.operationBusy(runtimeSeen)),
    setupRunning: setup?.state === "running",
  });
};

// --- background facts --------------------------------------------------------
//
// Two things a row wants that are far too slow for a poll: the newest release
// of each tool (a registry round trip each) and how much the volume holds (a
// `du` over every toolchain). Both refresh in the background and are served
// from memory; a poll never waits on either.
const LATEST_CACHE = `${STATE_DIR}/setup/latest-versions.json`;
const latestCache = createLatestCache({
  keys: () => [
    ...[...HARNESS_IDS].map((id) => `harness:${id}`),
    ...[...TOOLCHAIN_IDS].map((id) => `toolchain:${id}`),
    // Source control CLIs only once installed: nobody waits on a release of
    // one they never asked for, and gitea.com and codeberg.org are not asked.
    ...[...knownSourceControl].map((id) => `toolchain:${id}`),
    // The tools added beyond those, as the last status read listed them.
    ...[...knownPackages].map((id) => `package:${id}`),
  ],
  lookup: async (key, options) => {
    // On the first colon only: a package id can carry its own (npm:prettier).
    const cut = key.indexOf(":");
    const target = key.slice(0, cut);
    const id = key.slice(cut + 1);
    const manager = await loadHarness();
    if (target === "harness") return manager.latestRelease(id, options);
    if (target === "package") return manager.packages.latestRelease(id, options);
    return manager.toolchains.latestRelease(id, options);
  },
  read: async () => {
    const { readFile } = await import("node:fs/promises");
    return readFile(LATEST_CACHE, "utf8");
  },
  write: async (text) => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(LATEST_CACHE.replace(/\/[^/]+$/, ""), { recursive: true });
    await writeFile(LATEST_CACHE, text);
  },
});
/** mise's minimum release age in milliseconds, once read; null until then or when it is not a duration. */
let releaseAgeMs = null;

/** Each row with the newest release known for it (`latestVersion`, `latestCheckedAt`). */
const withLatest = (target, rows) => rows.map((row) => {
  const key = `${target}:${row.id}`;
  let release = latestCache.get(key);
  if (target === 'harness' && row.installed && [release.latestVersion, release.newestVersion].some(version => !Model.agentReleaseMatches(row, version))) {
    void latestCache.invalidate(key);
    void latestCache.refreshOne(key);
    release = latestCache.get(key);
  }
  return { ...row, ...release };
});

// --- added tools ---------------------------------------------------------------
//
// Any mise tool beyond the agents and toolchains (docker/harness/packages.mjs).
// The registry ships inside mise, so it is read once, kept parsed and
// compressed, and lets each row say what a tool is and which commands it
// provides. Versions and details ask the network, so they are fetched on
// demand, cached briefly, and shared by concurrent requests.
const knownPackages = new Set();
let registryLoad = null;
const packageRegistry = () => {
  registryLoad ??= (async () => {
    const entries = await (await loadHarness()).packages.registry();
    const byName = new Map();
    for (const entry of entries) {
      byName.set(entry.name, entry);
      for (const alias of entry.aliases) if (!byName.has(alias)) byName.set(alias, entry);
    }
    // The browser needs no full backend specs, only their kinds.
    const tools = entries.map(({ name, description, kinds, bins, aliases }) => ({ name, description, kinds, bins, aliases }));
    const body = Buffer.from(JSON.stringify({ tools }));
    return { entries, byName, body, gzipped: await gzip(body) };
  })().catch((error) => {
    registryLoad = null;
    throw error;
  });
  return registryLoad;
};

/** A package row with what the registry says about it, when it is in there. */
const withRegistry = async (rows) => {
  if (!rows.length) return rows;
  const registry = await withTimeout(packageRegistry(), 1000);
  if (!registry.ok) return rows;
  return rows.map((row) => {
    const entry = registry.value.byName.get(row.id);
    return entry ? { ...row, description: entry.description, bins: entry.bins } : row;
  });
};

// Picker openings fetch fresh versions; only concurrent reads share a lookup.
const versionsCache = createTtlCache({ ttlMs: 0 });
const infoCache = createTtlCache({ ttlMs: 6 * 60 * 60 * 1000 });

let artifactServices;
function artifacts() {
  if (!artifactServices) {
    const service = createArtifactService({ stateDir: STATE_DIR, home: CONTEXT_HOME, workspace: WORKSPACE,
      processes: harnessModule.processSnapshot, t3: t3Api });
    artifactServices = { service, auto: createArtifactAuto({ stateDir: STATE_DIR, service, recordEvent }) };
  }
  return artifactServices;
}
let storagePromise = null;
const loadStorage = () => {
  if (!storagePromise) storagePromise = (async () => {
    const harness = await loadHarness();
    if (typeof harnessModule.createStorageManager === "function") {
      return harnessModule.createStorageManager({ home: VOLUME, workspace: WORKSPACE, harness });
    }
    // An older harness fixture or installed module can coexist with checkout
    // console code. Resolve the new service without changing its installer.
    const source = await import(new URL("../harness/index.mjs", import.meta.url));
    return source.createStorageManager({ home: VOLUME, workspace: WORKSPACE });
  })().catch((error) => { storagePromise = null; throw error; });
  return storagePromise;
};

// --- global instructions --------------------------------------------------
const CONTEXT_HOME = process.env.HOME || "/home/t3";
const contextFs = async () => (await import("node:fs/promises"));
const skillsService = createSkillsService({ home: CONTEXT_HOME, env: process.env,
  onNativeChange: provider => gateways.syncNativeResources(provider),
  getHarness: async (provider) => (await harnessCache.snapshotCheap()).harnesses?.find((row) => row.id === provider),
});
const pluginsService = createPluginsService({ home: CONTEXT_HOME, env: process.env, baseDir: STATE_DIR, io: await contextFs(),
  getHarness: async provider => (await harnessCache.snapshotCheap()).harnesses?.find(row => row.id === provider),
});
const mcpService = createMcpService({ home: CONTEXT_HOME, env: process.env, baseDir: STATE_DIR,
  getHarness: async provider => (await harnessCache.snapshotCheap()).harnesses?.find(row => row.id === provider),
  onNativeChange: provider => gateways.syncNativeResources(provider),
  io: await contextFs(),
});
let credentialInstalled = null;
const credentials = createCredentialsService({ store: credentialStore, usage: createCredentialUsage({
  home: CONTEXT_HOME, baseDir: STATE_DIR, env: process.env, io: await contextFs(),
  installed: async () => credentialInstalled || [...((await harnessCache.snapshotCheap()).harnesses || []).filter(row => row.installed).map(row => row.id), 'native-provider-not-yet-reported'],
}), environmentId: async () => (await readFile(path.join(STATE_DIR, 'userdata/environment-id'), 'utf8')).trim() });
const gateways = createGatewayService({ baseDir: STATE_DIR, home: CONTEXT_HOME, env: process.env, io: await contextFs(),
  t3: createGatewayT3(t3Api), vault: createGatewayVault(credentialStore), processes: createGatewayProcesses(),
  getHarness: async (provider) => (await harnessCache.snapshotCheap()).harnesses?.find((row) => row.id === provider),
  onEvent: (text) => recordEvent("gateway.saved", text),
  // The running release decides which drivers a gateway can still steer.
  t3Version: async () => (await runtimeManager.status())?.version ?? null,
  compareVersions: (left, right) => harnessModule.compareVersions(left, right),
  providers: () => providersSnapshot(),
});
let filesPromise, filesInstance, filesPayloads = 0;
const loadFiles = () => filesPromise ??= loadStorage().then(storage => createFilesService({
  home: CONTEXT_HOME, workspace: WORKSPACE, stateDir: STATE_DIR, env: process.env, storage, processSnapshot: harnessModule.processSnapshot, t3: t3Api, recordEvent, withStopped: action => filesHold.withStopped(action),
})).then(service => filesInstance = service).catch(error => { filesPromise = null; throw error; });

// The browser image's agent browser, as built: the versions are build args the
// Dockerfile bakes into the environment. Absent on the core image.
const BROWSER = (() => {
  const chromium = existsSync(process.env.CHROME_PATH || "/usr/bin/chromium");
  if (!chromium && process.env.T3_IMAGE_VARIANT !== "browser") return null;
  return {
    chromium,
    playwrightMcp: process.env.T3_PLAYWRIGHT_MCP_VERSION || null,
    devtoolsMcp: process.env.T3_CHROME_DEVTOOLS_MCP_VERSION || null,
  };
})();

// --- offline-safe status ------------------------------------------------------
//
// `/status` and `/providers` stay responsive under `--network none`:
// every sub-read is local or bounded, provider data is served from bundled or
// cached state with an asynchronous refresh, and harness auth facts come from
// a coalesced refresh with a cheap local fallback. Nothing on these paths
// installs or updates: the manager reads are `status()` with
// `MISE_AUTO_INSTALL=false`, and the provider path only reads a file or
// fetches a catalogue.

// One authenticated refresh at a time, shared by concurrent polls; the cheap
// local read (`authenticate: false`: one `mise ls` plus filesystem checks)
// answers immediately when the budget loses. Authenticated probes can stall
// offline on remote API checks even though each is bounded, so the per-snapshot
// budget - not the probe timeout - is what keeps the endpoint within its five
// seconds.
const HARNESS_BUDGET_MS = 4000;
// Separate display caches: the existing 15-second CLI timeout bounds each
// background read, while status requests never wait for process startup.
const authLists = Object.fromEntries(["pairing", "session"].map((kind) => [kind,
  createListCache({ read: () => listJson(["auth", kind, "list", "--json"]) }),
]));

// T3 Code's own ChatGPT connection ignores the CLI's sign-in, so a row that says
// "Signed in" has to say so. A read that fails is no news about either of them.
const withT3SignIn = async (harness, harnesses) => {
  const rows = harnesses.map(toPublicHarness);
  const own = await loadProviderIntegration()
    .then(({ createProviderIntegration }) => createProviderIntegration({ harness }).ownSignIns())
    .catch(() => []);
  return rows.map((row) => ({ ...row, t3OwnSignIn: own.includes(row.id) }));
};

const harnessCache = createHarnessCache({
  full: async () => {
    const harness = await loadHarness();
    // The only authenticated read on the poll path: one bounded probe per
    // installed harness. Every poll in between serves the last verdicts
    // from `warm` instead of forking (~11 CLI execs per 15s poll, each with
    // a 20s timeout, mostly discarded when the 4s budget loses). Mutations
    // invalidate the cache, so a sign-in, install or uninstall still shows
    // at once. Local settings and installation facts are read separately on
    // every poll; only authentication verdicts use the longer cache.
    const { harnesses, degraded } = await harness.status({ authenticate: true });
    return { harnesses: await withT3SignIn(harness, harnesses), degraded };
  },
  cheap: async (poll) => {
    const harness = await loadHarness();
    const { harnesses, degraded } = await harness.status({ authenticate: false, poll });
    return { harnesses: await withT3SignIn(harness, harnesses), degraded };
  },
  budgetMs: HARNESS_BUDGET_MS,
  // Auth verdicts refresh here at most every 15 minutes; the manager also
  // caches each verdict, and every mutation invalidates this cache outright.
  refreshIntervalMs: 15 * 60 * 1000,
  freshLocal: true,
  onLocalChange: forgetSignInState,
});

// Who each source control CLI is signed in as, the same way: a check asks the
// CLI's server (glab its API), so it is refreshed in the background and a poll
// answers from what is known, or with no verdicts at all. The rows themselves
// come with the toolchains, from the same `mise ls`; the refresh asks about
// the rows the last poll read (`sourceControlRows`), and the manager caches
// each verdict until the CLI's credential files change.
let sourceControlRows = null;
const verdictRows = (verdicts) => Object.entries(verdicts).map(([id, auth]) => ({ id, auth }));
const sourceControlCache = createHarnessCache({
  full: async () => ({ harnesses: verdictRows(await (await loadHarness()).sourceControl.auth(sourceControlRows)), degraded: [] }),
  // While a check runs, the last verdicts reached, however old, without
  // asking any CLI: a slow server is not news about anyone's sign-in.
  cheap: async () => ({ harnesses: verdictRows((await loadHarness()).sourceControl.lastAuth()), degraded: [] }),
  budgetMs: HARNESS_BUDGET_MS,
});
/**
 * Read every source control sign-in again, from rows read afresh: after an
 * install, a sign-in or a sign-out, the last poll's rows are out of date (a
 * CLI that was installing then had no command to ask).
 */
const refreshSourceControl = () => {
  sourceControlRows = null;
  return sourceControlCache.invalidate();
};
/** The mise-installed source control CLIs the last status read found installed. */
const knownSourceControl = new Set();

/** Authenticated snapshot for /status and /harnesses; explicit cheap polls
 * skip the auth refresh and answer from local state only. Returns the public
 * card rows plus the freshness of the answer.
 */
const harnessLifecycleStatus = async (authenticate = true, poll) => {
  const snap = authenticate === false
    ? await harnessCache.snapshotCheap()
    : await harnessCache.snapshot(poll);
  return {
    harnesses: snap.harnesses,
    degraded: snap.degraded,
    cache: { at: snap.at, stale: snap.stale, source: snap.source, refreshing: snap.refreshing },
  };
};

const harnessStatus = async (options = {}) => {
  const snap = await harnessLifecycleStatus(options.authenticate !== false);
  return snap.harnesses;
};

// The absolute managed executable when one is runnable, else null. Sign-in and the API-key
// stdin flow run through this, so credentials land where the executable T3
// launches reads them.
const managedExecutable = async (id) => {
  try {
    const harness = await loadHarness();
    const facts = await harness.resolve(id, { authenticate: false });
    if (facts?.runnable && facts?.executable) return facts.executable;
  } catch { /* no managed executable */ }
  return null;
};

const HARNESS_IDS = new Set(["claude", "codex", "opencode", "grok", "cursor", "muse", "pi", "copilot", "fx", "kiro"]);

const lifecycleHttpStatus = (code) => {
  switch (code) {
    case "ok":
    case "up-to-date": return 200;
    case "busy": return 409;
    case "unknown-harness":
    case "unknown-toolchain": return 404;
    case "cancelled": return 409;
    case "provided-elsewhere": return 409;
    case "invalid-version":
    case "version-below-minimum":
    case "not-installed":
    case "unsupported-arch": return 400;
    default: return 500;
  }
};

/**
 * OpenCode takes a key per provider, and there are north of two hundred of them
 * - typing the id from memory is a guess. models.dev is the catalog OpenCode
 * itself resolves providers from, so offer that list and let the browser pick.
 *
 * The document is 4.5MB, which is not something to hand a phone on every page
 * load, so pull it here, keep the id, name, address and docs link, and cache that
 * to disk: a restart stays instant and an offline container keeps working. The
 * fallback below is only for a container that has never once reached the net.
 */
const PROVIDER_FALLBACK = [
  ["anthropic", "Anthropic"], ["openai", "OpenAI"], ["google", "Google"],
  ["openrouter", "OpenRouter"], ["deepseek", "DeepSeek"], ["xai", "xAI"],
  ["groq", "Groq"], ["mistral", "Mistral"], ["amazon-bedrock", "Amazon Bedrock"],
  ["azure", "Azure"], ["cerebras", "Cerebras"], ["together", "Together"],
  ["fireworks-ai", "Fireworks"], ["ollama", "Ollama"], ["opencode", "OpenCode Zen"],
].map(([id, name]) => ({ id, name }));

const PROVIDER_CACHE = `${process.env.T3CODE_HOME || `${process.env.HOME}/.t3`}/setup/providers.json`;
const PROVIDER_TTL_MS = 24 * 60 * 60 * 1000;
// The network fetch never blocks a response: it runs only as a background
// refresh behind `snapshot()`. Twelve seconds is generous for a slow edge
// precisely because no request waits on it.
const PROVIDER_FETCH_TIMEOUT_MS = 12_000;

const fetchProviderCatalog = async () => {
  const res = await fetch("https://models.dev/api.json", { signal: AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Object.entries(await res.json())
    .map(([id, p]) => catalogEntry(id, p))
    .sort((a, b) => a.name.localeCompare(b.name));
};

// Serve the catalogue immediately from memory, the disk cache, or the bundled
// fallback, and refresh asynchronously: under `--network none` this answers
// in milliseconds instead of waiting out the fetch timeout. The disk
// read and the fetch are the only I/O here; polling never installs anything.
const providerCache = createProviderCache({
  readFile: async () => {
    const { readFile } = await import("node:fs/promises");
    return readFile(PROVIDER_CACHE, "utf8");
  },
  writeFile: async (data) => {
    const { writeFile } = await import("node:fs/promises");
    return writeFile(PROVIDER_CACHE, data);
  },
  mkdir: async () => {
    const { mkdir } = await import("node:fs/promises");
    return mkdir(PROVIDER_CACHE.replace(/\/[^/]+$/, ""), { recursive: true });
  },
  fetchList: fetchProviderCatalog,
  fallback: PROVIDER_FALLBACK,
  ttlMs: PROVIDER_TTL_MS,
});

const providersSnapshot = () => providerCache.snapshot();

// Keep the provider catalog responsive while one shared credential read warms.
const openCodeCredentials = createListCache({ read: () => openCodeAuth.list(), ttlMs: 15_000, retryMs: 30_000 });


// The first-start preinstall runs in its own process, so the harness card's
// cache does not hear about an agent it just installed. Any change in its
// progress drops the cache, and the next poll shows the agent as it lands.
let lastSetupProgress = null;
let lastSetupState = null;
const noticeSetupProgress = (setup) => {
  const progress = setup ? JSON.stringify([setup.state, setup.items?.map((item) => item.state)]) : null;
  if (setup?.state === "finished" && lastSetupState === "running") {
    const done = (setup.items ?? []).filter((item) => item.state === "done");
    const agents = done.filter((item) => item.kind === "agent").length;
    const tools = done.length - agents;
    const what = [agents ? `${agents} agent${agents === 1 ? "" : "s"}` : null, tools ? `${tools} toolchain${tools === 1 ? "" : "s"}` : null]
      .filter(Boolean).join(" and ");
    recordEvent("setup.finished", what ? `First start finished: ${what}` : "First start finished");
  }
  lastSetupState = setup?.state ?? lastSetupState;
  if (progress === lastSetupProgress) return;
  const first = lastSetupProgress === null;
  lastSetupProgress = progress;
  if (!first) void harnessCache.invalidate().catch(() => {});
};

// A session the last read did not have is a device that just paired. The
// first read is the baseline, and a failed read changes nothing.
let knownSessions = null;
const noticeSessions = (sessions) => {
  if (!Array.isArray(sessions)) return;
  if (knownSessions) {
    for (const session of sessions) {
      if (!knownSessions.has(session.sessionId)) {
        recordEvent("device.paired", `Paired ${Model.deviceName(session)}`);
      }
    }
  }
  knownSessions = new Set(sessions.map((session) => session.sessionId));
};

const status = async () => {
  const where = publicUrl();
  // Concurrently, and each failure contained: an empty list and "could not
  // read" are different facts, and reporting the first when the second is true
  // is how a console tells you a comfortable lie. Whatever answers, answers.
  // Every leg is bounded so the whole stays inside the five-second offline
  // budget: health is localhost, the harness snapshot races its authenticated
  // refresh against a local fallback. Display-only `t3 auth` lists refresh
  // independently: CLI startup can exceed the request budget under CPU load.
  const degraded = [];
  // Taken before the facts below are read, never after: an operation that ends
  // while they are read then shows as still running beside the newer facts,
  // rather than finished beside the older ones (a toast saying "Installed"
  // over a row that still says Installing).
  const operationsSeen = Object.fromEntries([...operations].map(([key, { token: _token, controller: _controller, ...op }]) => [key, op]));
  const attempt = async (what, work, fallback) => {
    try {
      return await work();
    } catch (error) {
      degraded.push({ what, error: String(error?.message ?? error).slice(0, 200) });
      return fallback;
    }
  };
  const attemptTimed = async (what, work, ms, fallback) => {
    const raced = await withTimeout(Promise.resolve().then(work), ms);
    if (raced.ok) return raced.value;
    degraded.push({ what, error: String(raced.error ?? "unavailable").slice(0, 200) });
    return fallback;
  };
  // Keep the upgrade phase from the same side of the restart as these reads.
  // Otherwise a request begun during the snapshot can show "updated" beside
  // device lists which were deliberately unavailable while SQLite was parked.
  const runtimeSeen = await attempt("T3 Code updates", () => runtimeManager.status(), null);
  // Antigravity, as T3 reports it, read beside the rest. Its own short cache:
  // a poll waits on T3 only for the very first read.
  const antigravityRead = attempt("Antigravity", () => antigravity.status(), null);
  // One local `mise ls`: cheap enough to read on every poll. It lists the
  // source control CLIs too, whose sign-ins are read once it has.
  const poll = {};
  const toolchainRead = attemptTimed("toolchains", async () => (await loadHarness()).toolchains.status({ poll }), HARNESS_BUDGET_MS,
    { toolchains: [], sourceControl: [], degraded: [] });
  authLists.pairing.snapshot();
  authLists.session.snapshot();
  const [server, harnessSnap, toolchainSnap, setup, scmSnap, disk, connect, credentialSummary, gatewaySummary] = await Promise.all([
    attempt("server health", health, { ok: false, detail: "health check failed" }),
    attempt("agent probes", () => harnessLifecycleStatus(true, poll), {
      harnesses: [], degraded: [],
      cache: { at: null, stale: true, source: "unavailable", refreshing: false },
    }),
    toolchainRead,
    attempt("first-start setup", async () => {
      const manager = await loadHarness();
      return harnessModule.readPreinstall({ stateDir: manager.paths.stateDir });
    }, null),
    attempt("source control", async () => {
      const rows = (await toolchainRead)?.sourceControl;
      if (rows?.length) sourceControlRows = rows;
      return sourceControlCache.snapshot();
    }, { harnesses: [], degraded: [] }),
    loadStorage().then((storage) => storage.status()).catch(() => ({ error: "Storage is not available. Try refreshing." })),
    connectFacts(),
    attemptTimed('credentials', () => credentials.summary(), 1200, { count: null, attention: [], error: 'Saved credentials could not be read.' }),
    attemptTimed('gateways', () => gateways.summary(), 1200, { count: null, attention: [] }),
  ]);
  const antigravityRow = await antigravityRead;
  // Include any CLI results that finished beside the other status reads.
  const pairingRead = authLists.pairing.snapshot();
  const sessionRead = authLists.session.snapshot();
  const pairings = pairingRead.value ?? [];
  const sessions = sessionRead.value;
  const paired = Array.isArray(sessions) ? sessions.filter((session) => !isConsoleSession(session)) : sessions;
  const devices = Array.isArray(paired) ? await attempt("device labels", () => deviceLabels.apply(paired), paired) : paired;
  noticeSetupProgress(setup);
  noticeSessions(devices);
  // Added tools, with what the registry says about each; their ids feed the
  // background check for newer releases.
  const packageRows = await withRegistry(toolchainSnap?.packages ?? []);
  knownPackages.clear();
  for (const row of packageRows) if (row.configured) knownPackages.add(row.id);
  // Shown when T3 has the provider, or when T3 is up but would not answer the
  // console (the row says so); while T3 itself is down the page already says.
  const t3Agents = antigravityRow && (antigravityRow.available || (!antigravityRow.reachable && server?.ok)) ? [antigravityRow] : [];
  const harnesses = harnessSnap?.harnesses ?? [];
  credentialInstalled = [...harnesses, ...t3Agents].filter(row => row.installed).map(row => row.id);
  const verdicts = new Map((scmSnap?.harnesses ?? []).map((row) => [row.id, row.auth]));
  const sourceControl = (toolchainSnap?.sourceControl ?? []).map((row) => ({ ...row, auth: verdicts.get(row.id) ?? null }));
  knownSourceControl.clear();
  for (const row of sourceControl) if (row.installed && !row.inImage) knownSourceControl.add(row.id);
  for (const entry of harnessSnap?.degraded ?? []) {
    degraded.push({ what: `harness ${entry.what}`, error: String(entry.error ?? "").slice(0, 200) });
  }

  return {
    storage: disk,
    // uptimeSeconds is this service's: it starts with the container and is
    // only restarted by its own loop, which is rare and logged.
    server: { ...server, uptimeSeconds: Math.round(process.uptime()) },
    image: {
      version: process.env.T3_IMAGE_VERSION || null,
      variant: process.env.T3_IMAGE_VARIANT || null,
    },
    platform: `${process.platform}/${process.arch}`,
    publicUrl: where.url,
    // "env" (T3_PUBLIC_URL), "saved" (from this page) or "platform".
    publicUrlSource: where.source,
    // The platform's own address, also when something else overrides it, so
    // the page can offer to go back to it.
    publicUrlPlatform: platformUrl(process.env),
    t3: {
      runtime: runtimeSeen,
      port: Number(T3_PORT),
      bind: `${process.env.T3CODE_HOST || "0.0.0.0"}:${T3_PORT}`,
      // Under the image's supervisor (docker/run-t3.sh), this page can
      // restart it; the pid changing is how it sees the restart land.
      pid: t3Pid(),
    },
    connect,
    setupPort: PORT,
    // T3_SINGLE_PORT: both services behind one listener, this page under
    // `prefix` there. The page shows it beside the two ports it fronts.
    singlePort: SINGLE_PORT ? { port: SINGLE_PORT, prefix: SINGLE_PREFIX } : null,
    setupKeySource: KEY_SOURCE,
    setupKeyShort: KEY.length < SHORT_KEY_CHARS,
    // Settings an older image baked in that this container still carries, which
    // the user environment dropped for everything the entrypoint started
    // (docker/user-env.sh); only the container's configuration can remove them.
    legacyEnv: (process.env.T3_LEGACY_ENV ?? "").split(/\s+/).filter(Boolean),
    // Environment states where things live. Read them rather than printing a
    // plausible-looking default: a wrong path here is worse than no path.
    paths: {
      // What you mount is the home directory; the state dir lives inside it.
      volume: VOLUME,
      state: STATE_DIR,
      workspace: WORKSPACE,
      agents: `${STATE_DIR}/agents`,
      pairTtl: process.env.T3_PAIR_TTL || "30d",
      // From the background storage check; null until its first pass lands.
      volumeKind: disk.volumeKind,
      stateKind: disk.stateKind,
      workspaceKind: disk.workspaceKind,
      // The Docker volume behind each, when it is one: a name, or for an
      // anonymous volume the hash a command needs to copy it somewhere safer.
      volumeName: disk.volumeName ?? null,
      stateVolumeName: disk.stateVolumeName ?? null,
      workspaceVolumeName: disk.workspaceVolumeName ?? null,
      volumeBytes: disk.volumeBytes,
      workspaceProjects: disk.workspaceProjects,
    },
    browser: BROWSER,
    harnesses: [...withLatest("harness", harnesses), ...t3Agents],
    // Freshness of the harness facts above: `live` completed on this request,
    // `cache`/`cheap` are local or last-known state served because the
    // authenticated refresh exceeded its budget (it keeps running and warms
    // the next poll). A stale `signedIn` is the last definite verdict, never
    // a fresh claim.
    harnessCache: {
      at: harnessSnap?.cache?.at ?? null,
      stale: harnessSnap?.cache?.stale ?? true,
      source: harnessSnap?.cache?.source ?? "unavailable",
      refreshing: harnessSnap?.cache?.refreshing ?? false,
    },
    toolchains: withLatest("toolchain", toolchainSnap?.toolchains ?? []),
    // The CLI T3 Code drives for each source control host: the image's gh,
    // and glab, fj, tea and az, installed and updated like a toolchain. `auth`
    // is null until a background check has asked the CLI.
    sourceControl: withLatest("toolchain", sourceControl),
    sourceControlCache: { at: scmSnap?.at ?? null, stale: scmSnap?.stale ?? true, source: scmSnap?.source ?? "unavailable" },
    // How long mise waits before offering a new release as the newest.
    releaseAgeMs,
    updates: { refreshing: latestCache.refreshing(), manual: latestCache.manualPending(), errors: latestCache.errors(), checkedAt: latestCache.checkedAt() },
    // Every other tool in the global mise config, added here or with `mise use -g`.
    packages: withLatest("package", packageRows),
    // Local credential attention only. This never scans skills or connects.
    credentials: credentialSummary,
    // What the last health checks found. Asks neither the gateways nor T3.
    gateways: gatewaySummary,
    // Global instruction metadata; the editor fetches contents on demand.
    // Shared MCP metadata rides alongside; server entries stay server-side.
    context: await attempt("context", async () => {
      const [instructions, mcp] = await Promise.all([
        Context.contextStatus(await contextFs(), { baseDir: STATE_DIR, home: CONTEXT_HOME, env: process.env }),
        mcpService.status().catch((error) => ({ ok: false, error: String(error?.message ?? error) })),
      ]);
      return { ...instructions, mcp };
    }, {
      agentsMd: { present: false, bytes: 0, error: "unavailable" },
    }),
    // The background install of everything T3_PREINSTALL names, on a first
    // start: what it planned, where it is, and what failed (retried on the
    // next start, or from the row's own Install button).
    setup,
    // How the operations this page started ended, so a click that returned
    // 202 can still end in a toast or an error on the row.
    operations: operationsSeen,
    pairings,
    sessions: devices ?? [],
    authLists: Object.fromEntries([["pairing", pairingRead], ["session", sessionRead]]
      .map(([kind, { value, ...cache }]) => [kind, { ...cache, available: value !== null }])),
    events,
    degraded,
    autoUpdate: {
      policy: autoPolicy,
      state: AutoUpdate.summary(autoState),
      lastActivityAt,
      busy: await autoBusyReason().catch(() => null),
    },
  };
};

/** `t3 auth` prefixes JSON with log chatter; take the array and nothing else. */
const listJson = async (args) => {
  const { stdout } = await t3(args);
  const start = stdout.indexOf("[");
  if (start < 0) throw new Error("T3 Code returned no list");
  const rows = JSON.parse(stdout.slice(start));
  if (!Array.isArray(rows)) throw new Error("T3 Code returned an invalid list");
  return rows;
};

const revoke = async ({ kind, id }) => {
  if (kind !== "session" && kind !== "pairing") throw new Error("unknown kind");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(String(id ?? ""))) throw new Error("bad id");
  await t3(["auth", kind, "revoke", String(id)]);
  authLists[kind].invalidate();
  return { ok: true };
};

const mintPairing = async ({ ttl, label }) => {
  // argv, not a shell, but the CLI still parses a leading `-` as its own
  // flag (`--ttl --help` prints help instead of issuing a pairing). Refuse
  // flag-like values before anything else, so a bad ttl/label fails here
  // rather than as a confusing error from further down.
  if (ttl !== undefined && ttl !== null && ttl !== "" && (typeof ttl !== "string" || !/^[1-9][0-9]{0,6}[smhdw]$/.test(ttl))) {
    throw new Error('invalid ttl: use a duration like "30d" (a number followed by s, m, h, d or w)');
  }
  if (label !== undefined && label !== null && label !== "" && (typeof label !== "string" || !label.isWellFormed() || label.length > 128 || label.startsWith("-") || /[\x00-\x1F\x7F-\x9F]/.test(label))) {
    throw new Error("invalid label: use up to 128 characters without control characters or a leading -");
  }
  const { url } = publicUrl();
  if (!url) {
    throw new Error("Set the public URL first: a pairing link points at it, and without it a device has nowhere to go.");
  }
  const args = ["auth", "pairing", "create", "--base-url", url, "--json"];
  if (ttl) args.push("--ttl", ttl);
  if (label) args.push("--label", label);
  const { stdout } = await t3(args);
  const issued = JSON.parse(stdout.slice(stdout.indexOf("{")));
  authLists.pairing.invalidate();
  let qr = null;
  try {
    const { stdout: svg } = await run(QRENCODE, ["-t", "SVG", "-m", "1", "-o", "-", issued.pairUrl]);
    qr = svg;
  } catch {
    qr = null;
  }
  return { ...issued, qr };
};

/**
 * Save the address pairing links point at, or clear it (url null) to fall
 * back to the platform's. Refused while T3_PUBLIC_URL pins it, since the
 * container's configuration would win anyway, and refused when the address
 * answers as a different T3 Code server, which is always a mistake. An address
 * the container cannot reach itself is still saved: LAN and tailnet names
 * often cannot be, and the devices that use them are elsewhere.
 *
 * `check: false` skips asking the address: the page sends it for the address
 * it is open on, which the browser has just seen answer as this server.
 */
const setPublicUrl = async (value, { check: shouldCheck = true } = {}) => {
  if (String(process.env.T3_PUBLIC_URL ?? "").trim()) {
    return { http: 409, body: { ok: false, code: "pinned", error: "T3_PUBLIC_URL sets it in the container's configuration. Change it there, or remove it to set the address here." } };
  }
  if (value === null) {
    clearSaved(STATE_DIR);
    const where = publicUrl();
    recordEvent("url.cleared", where.url ? `Public URL back to ${where.platform}'s` : "Public URL cleared", where.url ? hostOf(where.url) : null);
    return { http: 200, body: { ok: true, publicUrl: where.url, publicUrlSource: where.source } };
  }
  const parsed = parsePublicUrl(value);
  if (parsed.error) return { http: 400, body: { ok: false, code: "invalid", error: parsed.error } };
  const check = shouldCheck ? await checkReaches(parsed.url, { localId: (await health()).environmentId }) : null;
  if (check?.reaches === "other") {
    return { http: 409, body: { ok: false, code: "other-server", check, error: `${hostOf(parsed.url)} answers as a different T3 Code server${check.label ? ` (${check.label})` : ""}. Pairing links there would pair with that one.` } };
  }
  writeSaved(STATE_DIR, parsed.url);
  recordEvent("url.set", "Public URL set", hostOf(parsed.url));
  return { http: 200, body: { ok: true, publicUrl: parsed.url, publicUrlSource: "saved", check } };
};

// --- restarting T3 Code ---------------------------------------------------
//
// T3 Code runs under docker/run-t3.sh, which starts it again when asked: a
// request file; its parent sends SIGTERM, exactly as for `docker stop`.
// Anything T3 Code only reads on a start (T3 Connect's link) then applies
// without anyone restarting the container.
const resolveRunDir = () => {
  const explicit = process.env.T3_RUN_DIR;
  if (!explicit) return `${process.env.T3CODE_HOME || `${process.env.HOME || "/home/t3"}/.t3`}/run`;
  if (!explicit.startsWith("/")) {
    console.error(`[setup] T3_RUN_DIR must be an absolute path (got '${explicit}'); refusing to start`);
    process.exit(1);
  }
  const normalized = path.normalize(explicit).replace(/\/+$/, "") || "/";
  if (normalized === "/" || normalized === "/tmp") {
    console.error(`[setup] T3_RUN_DIR must not be '${normalized}'; refusing to start`);
    process.exit(1);
  }
  return explicit;
};
const RUN_DIR = resolveRunDir();

const t3Pid = () => {
  let fd = null;
  try {
    fd = openSync(`${RUN_DIR}/t3.pid`, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return null;
    const pid = Number(readFileSync(fd, "utf8").trim());
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch {}
  }
};

// When T3 Code last started: the supervisor writes its pid file on each start.
const t3StartedAt = () => {
  try {
    return statSync(`${RUN_DIR}/t3.pid`).mtimeMs;
  } catch {
    return 0;
  }
};

const restartT3 = (why = null) => {
  const pid = t3Pid();
  if (!runtimeModule.supervisedChild(RUN_DIR, pid)) {
    return { http: 409, body: { ok: false, code: "unsupervised", error: "T3 Code is not running under the image's supervisor, so this page cannot restart it. Restart the container instead." } };
  }
  const request = `${RUN_DIR}/restart`;
  let fd = null;
  try {
    rmSync(request, { force: true });
    fd = openSync(request, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    writeFileSync(fd, `${new Date().toISOString()}\n`);
    closeSync(fd);
    fd = null;
  } catch (error) {
    if (fd !== null) try { closeSync(fd); } catch {}
    try { rmSync(request, { force: true }); } catch {}
    return { http: 500, body: { ok: false, error: `Could not restart T3 Code (${error.code ?? error.message}).` } };
  }
  forgetConnect();
  // The new release can require different native permission scopes. Do not
  // reconnect Setup's API with a credential issued by the previous release.
  t3Api.reset();
  recordEvent("t3.restarted", "Restarted T3 Code", why);
  return { http: 202, body: { ok: true, pid } };
};

const filesHold=createHoldControl({runDir:RUN_DIR,runtimeBusy:()=>runtimeModule.operationBusy(runtimeOperation()),readPid:t3Pid,
  restart:()=>restartT3('to change a managed file'),recordEvent,
  probe:async()=>{try{return (await fetch('http://127.0.0.1:'+T3_PORT+'/.well-known/t3/environment',{signal:AbortSignal.timeout(2000)})).ok;}catch{return false;}},
});

// --- T3 Connect -------------------------------------------------------------
//
// Through T3 Code's own CLI (connect.mjs says why). `status` starts a t3
// process, about a second of CPU, so the answer is kept: five minutes while
// nothing is happening, ten seconds while a link waits on T3 Code's start (so
// the page sees it come on). Anything this page does to Connect drops it.
const CONNECT_FRESH_MS = { idle: 5 * 60_000, pending: 10_000 };
let connectCache = { at: 0, value: null, refreshing: null };
let connectRevision = 0;
// When this service saw a sign-in finish. A link saved after T3 Code's last
// start still needs one; one saved before it is being made, and another
// restart would only interrupt that. Unknown (0) after this service restarts.
let connectLinkedAt = 0;

const refreshConnect = () => {
  const revision = connectRevision;
  connectCache.refreshing ??= t3(["connect", "status", "--json"])
    .then(async ({ stdout }) => {
      const value = connectState(jsonFrom(stdout));
      if (value) value.preferences = value.linked ? await connectPreferences.read().catch(() => null) : null;
      if (value?.preferences?.revoked) {
        Object.assign(value, { linked: false, revoked: true, state: value.desired ? "signin" : "off" });
      }
      if (revision !== connectRevision) return;
      connectCache = { at: Date.now(), value, refreshing: null };
    })
    .catch(() => {
      if (revision !== connectRevision) return;
      connectCache = { ...connectCache, at: Date.now(), refreshing: null };
    }).finally(() => { connectCache.refreshing = null; });
  return connectCache.refreshing;
};

const forgetConnect = (preferences) => {
  connectRevision += 1; // A read started before a settings save must not replace its result.
  const value = preferences && connectCache.value
    ? { ...connectCache.value, preferences, publishAgentActivity: preferences.publishAgentActivity }
    : connectCache.value;
  connectCache = { ...connectCache, value, at: 0 };
};

/**
 * The last answer, after a short wait for a fresh one when it is stale, with
 * `startedSinceLink`: whether T3 Code has started since the sign-in this
 * service saw finish (null when it saw none).
 */
const connectFacts = async () => {
  const fresh = connectCache.value?.state === "pending" ? CONNECT_FRESH_MS.pending : CONNECT_FRESH_MS.idle;
  if (Date.now() - connectCache.at > fresh) {
    await withTimeout(refreshConnect(), connectCache.value ? 300 : 3000);
  }
  if (!connectCache.value) return null;
  return { ...connectCache.value, startedSinceLink: connectLinkedAt ? t3StartedAt() > connectLinkedAt : null };
};

// --- source control sign-in ----------------------------------------------------
//
// gh, glab, fj and tea sign in with a token for one host, which the manager
// hands to the CLI on stdin (sourceControl.signIn). gh and az also sign in
// with a device code, which needs no token at all: `gh auth login --web` and
// `az login --use-device-code` print a page and a code, wait for someone to
// approve on any device, and exit. That is a sign-in session like an agent's,
// in the same sheet. az has no other way T3 Code would see: T3 asks
// `az account show`. The manager says what to run and how to read it; this
// owns the process, for as long as the code is good.
const startScmDeviceSignin = async (id) => {
  const manager = await loadHarness();
  const plan = await manager.sourceControl.deviceSignIn(id);
  if (!plan.ok) throw new Error(plan.error);
  const [command, ...args] = plan.command;
  const child = spawn(command, args, { env: plan.env, cwd: plan.cwd, stdio: ["ignore", "pipe", "pipe"] });
  const sessionId = randomBytes(9).toString("hex");
  const startedAt = Date.now();
  const session = {
    id: sessionId, agentId: id, state: "starting", url: null, code: null, needsCode: false,
    output: "", error: null, child, startedAt, expiresAt: startedAt + SESSION_TTL_MS,
  };
  const absorb = (chunk) => {
    session.output = (session.output + stripAnsi(String(chunk))).slice(-8000);
    if (session.url && session.code) return;
    const asked = plan.readPrompt(session.output);
    // The page and the code arrive together, or the sheet would offer a page
    // with nothing to type into it.
    if (!asked.url || !asked.code) return;
    session.url = asked.url;
    session.code = asked.code;
    run(QRENCODE, ["-t", "SVG", "-m", "1", "-o", "-", session.url])
      .then(({ stdout }) => { session.qr = stdout; })
      .catch(() => {});
    if (session.state === "starting") session.state = "awaiting-browser";
  };
  child.stdout.on("data", absorb);
  child.stderr.on("data", absorb);
  child.on("error", (error) => { sessionStore.settle(session, "failed", String(error.message)); });
  child.on("close", async (code) => {
    if (TERMINAL_STATES.has(session.state)) {
      forgetSignInState(id);
      void refreshSourceControl().catch(() => {});
      return;
    }
    if (code !== 0) {
      forgetSignInState(id);
      void refreshSourceControl().catch(() => {});
      sessionStore.settle(session, "failed", session.output.trim().split("\n").slice(-3).join(" ").slice(0, 300) || `exited with code ${code}`);
      return;
    }
    // Approved. What comes after (gh as git's credential helper) runs before
    // the sheet says done, so the next poll already reads the new sign-in.
    const finished = await manager.sourceControl.finishDeviceSignIn(id).catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
    try { await refreshSourceControl(); } catch { /* the next poll refreshes */ }
    if (TERMINAL_STATES.has(session.state)) return;
    session.state = "done";
    session.warning = finished.warning ?? null;
    recordEvent("signin.ok", `Signed in ${plan.name}`, finished.sourceControl?.auth?.host ?? plan.host ?? null);
    sessionStore.settle(session);
  });
  sessions.set(sessionId, session);
  setTimeout(() => {
    if (!TERMINAL_STATES.has(session.state)) {
      try { child.kill(); } catch {}
      sessionStore.settle(session, "failed", "The code expired before it was approved.");
    }
  }, SESSION_TTL_MS).unref?.();
  return session;
};

/** Sign a source control CLI in with a token, or out; either way the next poll sees it. */
const sourceControlSignIn = async (input, out = false) => {
  const manager = await loadHarness();
  const id = String(input?.id ?? "");
  const result = out
    ? await manager.sourceControl.signOut(id, { host: input?.host, account: input?.account })
    : await manager.sourceControl.signIn(id, { host: input?.host, token: input?.token });
  // The manager has just read the verdict afresh; asking the CLI again for
  // the page would only cost another round trip to its server.
  try { await refreshSourceControl(); } catch { /* the next poll refreshes */ }
  const name = result.sourceControl?.name ?? harnessModule?.getSourceControl?.(id)?.name ?? id;
  if (result.ok) recordEvent(out ? "signin.out" : "signin.ok", `${out ? "Signed out" : "Signed in"} ${name}`, result.host ?? input?.host ?? null);
  const http = result.ok ? 200 : ["invalid-host", "invalid-token", "unsupported"].includes(result.code) ? 400
    : result.code === "unknown-toolchain" ? 404 : result.code === "not-installed" ? 409 : 422;
  return { http, body: result };
};

/**
 * `t3 connect link --headless`, as a sign-in session the page's sheet shows
 * like an agent's device sign-in: a link, a code, and a wait for approval.
 * The link it saves is made on T3 Code's next start; the page offers that
 * restart once this is done.
 */
const startConnectLink = (mode = "managed") => {
  if (!["managed", "publish_only"].includes(mode)) throw new Error("Choose a T3 Connect tunnel or notifications only.");
  const child = spawn(T3_LAUNCHER, ["connect", "link", "--headless", ...(mode === "publish_only" ? ["--publish-only"] : [])], {
    env: { ...process.env, NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const id = randomBytes(9).toString("hex");
  const session = {
    id, agentId: "connect", state: "starting", url: null, code: null, needsCode: false,
    output: "", error: null, child, startedAt: Date.now(), identity: null,
  };
  const absorb = (chunk) => {
    session.output = (session.output + stripAnsi(String(chunk))).slice(-8000);
    const seen = parseLinkOutput(session.output);
    if (!session.url && seen.url) {
      session.url = seen.url;
      run(QRENCODE, ["-t", "SVG", "-m", "1", "-o", "-", session.url])
        .then(({ stdout }) => { session.qr = stdout; })
        .catch(() => {});
    }
    session.code ??= seen.code;
    if (seen.expiresInMs && !session.expiresAt) session.expiresAt = Date.now() + seen.expiresInMs;
    session.identity ??= seen.identity;
    if (session.url && session.state === "starting") session.state = "awaiting-browser";
  };
  child.stdout.on("data", absorb);
  child.stderr.on("data", absorb);
  child.on("error", (error) => { sessionStore.settle(session, "failed", String(error.message)); });
  child.on("close", (code) => {
    forgetConnect();
    if (TERMINAL_STATES.has(session.state)) return;
    if (code === 0 && parseLinkOutput(session.output).authorized) {
      session.state = "done";
      connectLinkedAt = Date.now();
      recordEvent("connect.linked", "Signed in to T3 Connect", session.identity);
      sessionStore.settle(session);
      return;
    }
    sessionStore.settle(session, "failed", session.output.trim().split("\n").slice(-3).join(" ").slice(0, 300) || `exited with code ${code}`);
  });
  sessions.set(id, session);
  setTimeout(() => {
    if (!TERMINAL_STATES.has(session.state)) {
      try { child.kill(); } catch {}
      sessionStore.settle(session, "failed", "Timed out waiting for the approval.");
    }
  }, SESSION_TTL_MS).unref?.();
  return session;
};

/** Off again: the environment leaves the relay, and the sign-in is kept. */
const unlinkConnect = async () => {
  try {
    await t3(["connect", "unlink"]);
  } catch (error) {
    const said = String(error?.stdout ?? "").trim() || String(error?.stderr ?? "").trim() || String(error?.message ?? error);
    return { http: 500, body: { ok: false, error: said.split("\n").slice(-2).join(" ").slice(0, 300) } };
  } finally {
    forgetConnect();
  }
  recordEvent("connect.unlinked", "Turned T3 Connect off");
  return { http: 200, body: { ok: true, connect: await connectFacts() } };
};

/**
 * Replace the setup key with a new one, kept on the volume. Every browser
 * signed in with the old key, and anything holding it, is shut out; the CLIs
 * read the new one from the file. Not while T3_SETUP_KEY sets it: the
 * container's configuration would put the old one back on the next start.
 */
const replaceKey = () => {
  if (KEY_SOURCE === "env") {
    return { http: 409, body: { ok: false, code: "pinned", error: "T3_SETUP_KEY sets the key in the container's configuration. Change it there." } };
  }
  const key = newKey();
  try {
    writeKeyFile(STATE_DIR, key);
  } catch (error) {
    return { http: 500, body: { ok: false, error: `The volume could not keep a new key (${error.code ?? error.message}).` } };
  }
  KEY = key;
  KEY_SOURCE = "volume";
  keyGuesses.clearFailures();
  recordEvent("key.replaced", "Setup key replaced");
  return { http: 200, body: { ok: true, key, source: KEY_SOURCE } };
};

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
};

// --- agent authentication ---------------------------------------------------
//
// Every one of these CLIs has a headless path, established by running them:
//   grok    login --device-auth   prints a URL and a code, then polls. No input.
//   cursor  login (NO_OPEN_BROWSER) prints a URL, then polls. No input.
//   claude  setup-token           prints a URL, then waits for a pasted code.
//   codex   login --with-api-key  reads the key from stdin. No browser.
//   opencode                      uses its managed major version’s credential store.
//
// The browser flows are TUIs, so they are run under `script` for a pty and
// their output is stripped of escapes before anything is scraped out of it.
import { spawn } from "node:child_process";
import { writeFile, mkdir, readFile } from "node:fs/promises";

const AGENTS = {
  claude: { name: "Claude Code",
    // `setup-token` mints a 1-year CI token and prints it; `auth login` is the
    // sign-in that actually leaves this container authenticated, which is what
    // the panel reports and what the agents then use.
    signin: { argv: ["claude", "auth", "login"], pty: true, expectsCode: true } },
  codex: { name: "Codex",
    apiKey: { kind: "stdin", argv: ["codex", "login", "--with-api-key"] },
    // Plain `codex login` starts a callback server on localhost:1455, which a
    // browser on any other machine cannot reach - it lands on the user's own
    // localhost instead. Codex says so itself and offers the device flow.
    signin: { argv: ["codex", "login", "--device-auth"], pty: true } },
  grok: { name: "Grok Build",
    signin: { argv: ["grok", "login", "--device-auth"], pty: false } },
  cursor: { name: "Cursor",
    signin: { argv: ["cursor-agent", "login"], pty: true, env: { NO_OPEN_BROWSER: "1" } } },
  fx: { name: "fx", signin: { argv: ["fx", "login", "vercel"], pty: false } },
  kiro: { name: "Kiro", signin: { argv: ["kiro-cli", "login", "--license", "free", "--use-device-flow"], pty: false } },
  copilot: { name: "GitHub Copilot" },
  muse: { name: "Muse Code",
    apiKey: { kind: "stdin", argv: ["muse", "auth", "set", "--api-key-stdin"] },
    signin: { argv: ["muse", "login"], pty: false } },
  opencode: { name: "OpenCode", apiKey: { kind: "opencode" } },
  // A key per provider in Pi's auth.json. Subscriptions sign in with /login
  // inside Pi itself, which has no command Setup could drive.
  pi: { name: "Pi", apiKey: { kind: "pi" } },
  // Signed in through T3's own Google flow (startAntigravitySignin).
  antigravity: { name: "Antigravity" },
};

const stripAnsi = (text) =>
  text
    .replace(/\u001b\]8;[^\u0007\u001b]*(\u0007|\u001b\\)/g, "")  // OSC-8 hyperlinks
    .replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "")                  // CSI
    .replace(/\u001b[()][A-Za-z0-9]/g, "")
    .replace(/\u001b[<-?]/g, "");

/**
 * Claude renders its sign-in URL as an OSC-8 hyperlink, wrapped across several
 * lines. The visible text is therefore broken into pieces and scraping it
 * yields a truncated URL missing every parameter after client_id - but the
 * escape sequence carries the whole thing as its target, so read that first
 * and only fall back to plain text for the CLIs that print one.
 */
const OSC8 = /\u001b\]8;[^;]*;([^\u0007\u001b]+)(?:\u0007|\u001b\\)/g;

const findUrl = (raw, stripped) => {
  const targets = [...raw.matchAll(OSC8)].map((m) => m[1]).filter((u) => /^https?:/.test(u));
  const plain = stripped.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
  const all = [...targets, ...plain];
  if (all.length === 0) return null;
  return all.sort((a, b) => b.length - a.length)[0];
};
const findCode = (text) => (text.match(/\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/) ?? [null])[0];

const sessionStore = createSessionStore();
const { sessions } = sessionStore;
const SESSION_TTL_MS = 15 * 60 * 1000;
const SUBMIT_TTL_MS = 90 * 1000;

const shellQuote = (value) =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(String(value ?? ""))
    ? String(value ?? "")
    : `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;

const startSignin = async (agentId) => {
  const agent = AGENTS[agentId];
  if (!agent?.signin) throw new Error(`${agentId} has no browser sign-in`);
  const { argv: baseArgv, pty, env, expectsCode } = agent.signin;

  // Run the sign-in through the managed executable when one is runnable, so
  // credentials land where the harness T3 launches reads them.
  // argv stays fixed per agent - only the binary is resolved, never built from
  // request input - so the shell that `script` needs cannot be steered.
  const managed = await managedExecutable(agentId);
  if (!managed) throw new Error(`${agentId} is not installed`);
  const argv = [managed, ...baseArgv.slice(1)];
  const [cmd, args] = pty
    ? [SCRIPT, ["-qec", argv.map(shellQuote).join(" "), "/dev/null"]]
    : [argv[0], argv.slice(1)];

  const child = spawn(cmd, args, {
    env: { ...process.env, ...(env ?? {}), NO_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const id = randomBytes(9).toString("hex");
  const session = {
    id, agentId, state: "starting", url: null, code: null,
    needsCode: Boolean(expectsCode), output: "", error: null, child,
    startedAt: Date.now(),
  };

  // Keep a window of the raw stream too: the escape sequences carry the real
  // hyperlink targets, and stripping them first loses the URL.
  let raw = "";
  const absorb = (chunk) => {
    raw = (raw + String(chunk)).slice(-20000);
    session.output = (session.output + stripAnsi(String(chunk))).slice(-8000);
    if (!session.url) {
      session.url = findUrl(raw, session.output);
      if (session.url) {
        run(QRENCODE, ["-t", "SVG", "-m", "1", "-o", "-", session.url])
          .then(({ stdout }) => { session.qr = stdout; })
          .catch(() => {});
      }
    }
    session.code ??= findCode(session.output);
    if (session.url && session.state === "starting") {
      session.state = session.needsCode ? "awaiting-code" : "awaiting-browser";
    }
    // A rejected code does not end the process: `claude setup-token` prints the
    // error and offers "Press Enter to retry", so waiting for an exit waits for
    // ever. Take the verdict from the output instead. The message itself is a
    // half-redrawn TUI frame, so say something useful rather than quoting it.
    if (session.state === "submitted" && /OAuth error|Press Enter to retry/i.test(session.output)) {
      sessionStore.settle(session, "failed", "That code was not accepted. Copy the whole value from the "
        + "address bar, including everything after the #, and try again.");
      try { child.kill(); } catch {}
    }
  };
  child.stdout.on("data", absorb);
  child.stderr.on("data", absorb);
  child.on("error", (err) => { sessionStore.settle(session, "failed", String(err.message)); });
  child.on("close", (code) => {
    // Either way the CLI may have written credentials, so re-probe next time.
    forgetSignInState(agentId);
    // A verdict already reached wins. We kill the child ourselves once the
    // output says the code was rejected, and `script` reports that kill as a
    // clean exit - which used to overwrite "failed" with "done" and tell
    // someone they were signed in when they had just been turned away.
    if (TERMINAL_STATES.has(session.state)) return;
    session.state = code === 0 ? "done" : "failed";
    if (session.state === "done") recordEvent("signin.ok", `Signed in ${agent.name}`);
    if (code !== 0 && !session.error) {
      session.error = session.output.trim().split("\n").slice(-3).join(" ").slice(0, 300)
        || `exited with code ${code}`;
    }
    sessionStore.settle(session);
  });

  sessions.set(id, session);
  setTimeout(() => {
    if (!TERMINAL_STATES.has(session.state)) {
      try { session.child.kill(); } catch {}
      sessionStore.settle(session, "failed", "Timed out waiting for the browser step.");
    }
  }, SESSION_TTL_MS).unref?.();
  // Waiting for the process to exit is the wrong finish line. These CLIs are
  // terminal UIs: several print their result and stay up. The question is not
  // "did it exit" but "is this agent signed in now", and we already have a way
  // to ask that - the manager's bounded probe of the managed executable - so
  // ask it, and keep the deadline for the case where nothing ever becomes true.
  const probeManagedAuth = async () => {
    try {
      const harness = await loadHarness();
      const facts = await harness.resolve(agentId, { authenticate: true });
      return facts?.authenticated ?? null;
    } catch {
      return null;
    }
  };
  // Only a transition counts. Someone signing in again while already signed in
  // - to switch accounts, say - would otherwise see the attempt declared done
  // before they had touched it.
  let wasSignedIn = null;
  probeManagedAuth().then((v) => { wasSignedIn = v; }).catch(() => {});
  const watchSession = setInterval(async () => {
    const live = sessions.get(id);
    if (!live || TERMINAL_STATES.has(live.state)) return;
    if (wasSignedIn !== true && (await probeManagedAuth()) === true) {
      try { live.child.kill(); } catch {}
      recordEvent("signin.ok", `Signed in ${agent.name}`);
      forgetSignInState(agentId);
      sessionStore.settle(live, "done");
      return;
    }
    if (live.state !== "submitted") return;
    if (Date.now() - (live.submittedAt ?? Date.now()) < SUBMIT_TTL_MS) return;
    try { live.child.kill(); } catch {}
    sessionStore.settle(live, "failed", "The CLI never reported being signed in after the code was sent.");
  }, 4000);
  watchSession.unref?.();
  session.watch = watchSession;
  child.on("close", () => clearInterval(watchSession));
  return session;
};

/**
 * T3 owns Antigravity's Google sign-in and chooses whether the browser returns
 * a loopback address or an authorization code. The console relays that response.
 */
const startAntigravitySignin = async () => {
  const id = randomBytes(9).toString("hex");
  const session = {
    id, agentId: "antigravity", state: "starting", url: null, code: null,
    needsCode: true, output: "", error: null, child: null, t3: true,
    flow: null, flowId: null, codePrompt: null, expiresAt: null, startedAt: Date.now(),
  };
  sessions.set(id, session);
  const end = (state, error = null) => {
    if (TERMINAL_STATES.has(session.state)) return;
    session.state = state;
    session.error = error;
    session.url = null;
    session.codePrompt = null;
    session.flow?.close();
    sessionStore.settle(session);
  };
  try {
    session.flow = await antigravity.signIn((state) => {
      if (TERMINAL_STATES.has(session.state)) return;
      const expires = Date.parse(state.expiresAt ?? "");
      if (Number.isFinite(expires)) session.expiresAt = expires;
      if (state.phase === "waiting" && state.authorizationUrl) {
        session.url = state.authorizationUrl;
        session.codePrompt = antigravityCodePrompt(state.interaction);
        if (session.state === "starting") session.state = "awaiting-code";
      } else if (state.phase === "verifying") {
        session.state = "submitted";
      } else if (state.phase === "succeeded") {
        end("done");
        recordEvent("signin.ok", "Signed in Antigravity");
        void antigravity.recheck().catch(() => {});
      } else if (state.phase === "failed") {
        end("failed", state.message ?? "Google sign-in did not finish.");
      } else if (state.phase === "cancelled") {
        end("cancelled", state.message ?? null);
      }
    });
    session.flowId = session.flow.flowId;
    if (TERMINAL_STATES.has(session.state)) session.flow.close();
  } catch (error) {
    end("failed", String(error?.message ?? error).slice(0, 300));
  }
  // T3 gives a flow a few minutes; this only catches a flow nobody ended.
  setTimeout(() => {
    if (TERMINAL_STATES.has(session.state)) return;
    if (session.flowId) void antigravity.cancelSignIn(session.flowId).catch(() => {});
    end("failed", "Timed out waiting for the browser step.");
  }, SESSION_TTL_MS).unref?.();
  return session;
};

const publicSession = (s) => ({
  id: s.id, agent: s.agentId, state: s.state, url: s.url, code: s.code, qr: s.qr ?? null,
  needsCode: s.needsCode, error: s.error, identity: s.identity ?? null, warning: s.warning ?? null,
  googleAuthorizationCode: Boolean(s.codePrompt),
  // When the wait for the browser step gives up, for the device code's countdown.
  startedAt: s.startedAt, expiresAt: s.expiresAt ?? s.startedAt + SESSION_TTL_MS,
  tail: s.output.trim().split("\n").slice(-4).join("\n"),
});

const setApiKey = async (agentId, key, providerId, { replaceSubscription = false } = {}) => {
  const agent = AGENTS[agentId];
  if (!agent?.apiKey) throw new Error(`${agentId} does not take a stored API key`);
  if (!key || key.length > 500) throw new Error("Enter a key");

  if (agent.apiKey.kind === "stdin") {
    const managed = await managedExecutable(agentId);
    if (!managed) throw new Error(`${agentId} is not installed`);
    const [bin, ...rest] = [managed, ...agent.apiKey.argv.slice(1)];
    await new Promise((resolve, reject) => {
      const child = spawn(bin, rest, {
        env: process.env, stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (c) => { out += c; });
      child.stderr.on("data", (c) => { out += c; });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(stripAnsi(out).trim().slice(-200) || "login failed")));
      child.stdin.end(`${key}\n`);
    });
    await refreshSignInState(agentId);
    recordEvent("signin.ok", `Saved an API key for ${agent.name}`);
    return { ok: true };
  }

  if (agent.apiKey.kind === "opencode") {
    const result = await openCodeAuth.saveKey(providerId, key);
    recordEvent("signin.ok", `Added a ${providerId} key to OpenCode`);
    return result;
  }

  if (agent.apiKey.kind === "pi") {
    const result = await piAuth.saveKey(providerId, key, { replaceSubscription });
    recordEvent("signin.ok", `Saved a ${piProviderName(providerId)} key for Pi`);
    return result;
  }

  throw new Error("unsupported");
};

const openCodeAuth = createOpenCodeAuth({
  home: process.env.HOME || "/home/t3", env: process.env,
  resolve: async () => (await loadHarness()).resolve("opencode", { authenticate: false }),
  onChange: async () => { openCodeCredentials.invalidate(); await refreshSignInState("opencode"); },
});

// Pi's auth.json, written under Pi's own lock. A change drops the cached
// sign-in verdict, so the next poll asks Pi again.
const piAuth = createPiAuth({
  home: process.env.HOME || "/home/t3", env: process.env,
  onChange: () => refreshSignInState("pi"),
});

/** Remove all saved sign-ins for one provider; other providers stay. */
const removeApiKey = async (agentId, providerId) => {
  if (agentId === "pi") {
    const result = await piAuth.removeProvider(providerId);
    if (result.removed) recordEvent("signin.out", `Removed the ${piProviderName(providerId)} sign-in from Pi`);
    return result;
  }
  if (agentId !== "opencode") throw new Error(`${agentId} keeps no per-provider keys here`);
  return openCodeAuth.removeProvider(providerId);
};

// Pi's key sheet: the providers it takes a key for, and what is saved now.
// Only provider ids and credential kinds leave the server, never a secret.
const piProviders = async () => {
  let saved = [], env = [], error = null;
  try { ({ saved, env } = await piAuth.list()); }
  catch (failure) { error = String(failure?.message ?? failure); }
  return {
    providers: PI_KEY_PROVIDERS.map(({ id, name }) => ({ id, name })),
    configured: saved.map((entry) => entry.provider),
    names: Object.fromEntries([...saved, ...env].map((entry) => [entry.provider, piProviderName(entry.provider)])),
    credentials: { available: error === null, refreshing: false, stale: false, error, saved, env },
    cache: { at: null, stale: false, source: "pi", refreshing: false },
  };
};

const send = (res, code, body, headers = {}) => {
  res.writeHead(code, { "cache-control": "no-store", ...headers });
  res.end(body);
};
const sendJson = (res, code, value, headers = {}) =>
  send(res, code, JSON.stringify(value), { "content-type": "application/json", ...headers });

const cookieFrom = (req) => cookieValue(req.headers.cookie, COOKIE);

const readBody = async (req, maxBytes = 64 * 1024) => {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

// ---------------------------------------------------------------------------
// Ports
//
// A dev server started inside the container - by the user in a T3 Code terminal
// or by an agent - listens on a port nothing outside the container can reach.
// The whole premise here is that a phone is enough, so "now SSH in and forward
// a port" is not an answer. cloudflared publishes it instead: one click, a
// public https URL, and a QR code to open it on the device in your hand.
//
// This module is the only place tunnels are started or stopped. `t3-expose`
// does not run cloudflared itself - it calls this API - so the terminal and the
// page cannot hold different ideas about what is exposed.
// ---------------------------------------------------------------------------

// An explicit path is taken as is; anything else is resolved once here, the
// same way the other tools are, so later PATH changes cannot redirect it.
const CLOUDFLARED = (() => {
  const override = process.env.T3CODE_CLOUDFLARED_PATH;
  if (override && path.isAbsolute(override)) return override;
  if (override) return resolveTool(override, []);
  return resolveTool("cloudflared", ["/usr/local/bin/cloudflared", "/usr/bin/cloudflared"]);
})();
const EXPOSED_FILE = `${STATE_DIR}/exposed-ports.json`;

// Ports that belong to the container's own plumbing rather than to anything a
// user started. Exposing the setup page itself would be a foot-gun.
const RESERVED = new Set([PORT, Number(process.env.T3CODE_PORT ?? 3773), SINGLE_PORT].filter(Boolean));

// Ports the kernel hands out at random, which is where T3 Code's own agent
// probes and other short-lived internals land. They appear and vanish every
// few seconds, so listing them makes the panel churn and buries the dev server
// someone actually started. Discovery hides them; `t3-expose <port>` still
// publishes one by number if you really did start something up there.
const ephemeralRange = () => {
  try {
    const [lo, hi] = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
      .trim().split(/\s+/).map(Number);
    if (Number.isInteger(lo) && Number.isInteger(hi) && lo < hi) return [lo, hi];
  } catch { /* not Linux, or /proc not mounted */ }
  return [32768, 60999];
};

const EPHEMERAL = ephemeralRange();

/**
 * What is in LISTEN state, whatever interface it bound to: one entry per port
 * with the owning process and bind address (ports.mjs does the parsing).
 */
const listeners = async () => {
  // A dev server bound to 127.0.0.1 is the normal case and the one that most
  // needs a tunnel, so loopback-only listeners are included deliberately.
  // -p names the owning process, which is how cloudflared's own metrics
  // listener gets filtered out: publishing a port opened a second "port" in
  // this list, which is confusing and not something anyone would want to expose.
  const { stdout } = await run(SS, ["-H", "-l", "-t", "-n", "-p"]).catch(() => ({ stdout: "" }));
  return parseListeners(stdout, { reserved: RESERVED, ephemeral: EPHEMERAL }).map(({ pid, ...entry }) => {
    // The command line names a dev server far better than ss does.
    let argv = null;
    try { if (pid) argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { /* gone, or not ours */ }
    const process = processLabel(argv, entry.process);
    return { ...entry, process, looksLikeDatabase: entry.looksLikeDatabase || looksLikeDatabase(entry.port, process) };
  });
};

/** port -> { port, state, url, error, startedAt, child } */
const tunnels = new Map();

const publicTunnel = ({ port, state, url, error, startedAt, qr }) =>
  ({ port, state, url: url ?? null, error: error ?? null,
     startedAt: startedAt ?? null, qr: qr ?? null });

// Written for anything that wants to read the state without asking the server -
// a status line, a doctor check, a human with `cat`. The API is the source of
// truth; this file only ever mirrors it.
const persistExposed = () => {
  try {
    const live = [...tunnels.values()]
      .filter((t) => t.state === "open")
      .map(({ port, url, startedAt }) => ({ port, url, startedAt }));
    writeFileSync(EXPOSED_FILE, `${JSON.stringify({ exposed: live }, null, 2)}\n`, { mode: 0o600 });
  } catch { /* the state volume may be read-only; the API still works */ }
};

const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

// cloudflared retries a blocked edge forever rather than exiting, so without
// this a firewalled network shows a spinner that never resolves and a CLI that
// times out saying nothing useful. Its own precheck already knows: it reports
// hard_fail when neither QUIC nor HTTP/2 can reach the edge. Say so instead.
const EDGE_UNREACHABLE = /precheck complete.*hard_fail=true/i;
// A hostname is assigned before any connection to the edge is established, so
// the URL alone is not proof the tunnel carries traffic - on a network that
// blocks the edge you get a name that answers 530. cloudflared logs this line
// when a connection is actually up, and T3 Code watches for the same one.
const EDGE_REGISTERED = /Registered tunnel connection/i;
const EDGE_MESSAGE =
  "cannot reach the Cloudflare edge from this network - it needs outbound "
  + "UDP 7844, or HTTP/2 to argotunnel.com";

const startTunnel = (rawPort) => {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("port must be between 1 and 65535");
  }
  if (RESERVED.has(port)) {
    throw new Error(`port ${port} belongs to T3 Code itself`);
  }
  const existing = tunnels.get(port);
  if (existing && existing.state !== "failed") return existing;

  const child = spawn(CLOUDFLARED, [
    "tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`,
  ], { stdio: ["ignore", "pipe", "pipe"] });

  const tunnel = { port, state: "starting", url: null, error: null, startedAt: Date.now(), child };
  tunnels.set(port, tunnel);

  // cloudflared prints the assigned hostname to stderr, banner-style. Watch both
  // streams rather than guessing which release writes where.
  const watch = (chunk) => {
    const text = String(chunk);
    const match = text.match(QUICK_TUNNEL_URL);
    if (match) tunnel.url ??= match[0];
    if (EDGE_REGISTERED.test(text)) tunnel.registered = true;

    // Open means both: a hostname to hand out, and a connection to carry it.
    if (tunnel.url && tunnel.registered && tunnel.state !== "open") {
      tunnel.state = "open";
      persistExposed();
      recordEvent("port.published", `Published port ${port} to`, tunnel.url.replace(/^https:\/\//, ""));
      // Rendered here rather than in the browser for the same reason pairing
      // does it: qrencode is already in the image, and the device that needs
      // to scan this is rarely the one showing the page.
      run(QRENCODE, ["-t", "SVG", "-m", "1", "-o", "-", tunnel.url])
        .then(({ stdout }) => { tunnel.qr = stdout; })
        .catch(() => { tunnel.qr = null; });
    }
    tunnel.log = `${(tunnel.log ?? "") + text}`.slice(-4000);

    if (tunnel.state === "starting" && EDGE_UNREACHABLE.test(tunnel.log)) {
      tunnel.state = "failed";
      tunnel.error = EDGE_MESSAGE;
      try { tunnel.child.kill(); } catch { /* already gone */ }
      persistExposed();
    }
  };
  child.stdout.on("data", watch);
  child.stderr.on("data", watch);

  child.on("exit", (code) => {
    // A tunnel we stopped on purpose is already gone from the map.
    if (tunnels.get(port) !== tunnel) return;
    if (tunnel.state === "failed") return;   // already diagnosed above
    tunnel.state = "failed";
    tunnel.error = tunnel.url
      ? `tunnel closed unexpectedly (exit ${code})`
      : firstUsefulLine(tunnel.log) || `cloudflared exited ${code}`;
    tunnel.url = null;
    persistExposed();
  });
  child.on("error", (error) => {
    tunnel.state = "failed";
    tunnel.error = String(error?.message ?? error);
    persistExposed();
  });

  return tunnel;
};

// cloudflared is chatty; surface the line that actually says what went wrong.
const firstUsefulLine = (log) => {
  for (const line of String(log ?? "").split("\n")) {
    const text = line.replace(/^\S+Z\s+/, "").trim();
    if (/ERR|error|failed|refused/i.test(text)) return text.slice(0, 200);
  }
  return "";
};

const stopTunnel = (rawPort) => {
  const port = Number(rawPort);
  const tunnel = tunnels.get(port);
  if (!tunnel) return { ok: false, error: `port ${port} is not exposed` };
  tunnels.delete(port);
  try { tunnel.child.kill("SIGTERM"); } catch { /* already gone */ }
  persistExposed();
  if (tunnel.state === "open") recordEvent("port.stopped", `Stopped publishing port ${port}`);
  return { ok: true, port };
};

const portsStatus = async () => {
  const found = await listeners();
  return {
    // `available` means cloudflared can run at all; the page says so plainly
    // rather than letting every Expose click fail with the same opaque error.
    available: existsSync(CLOUDFLARED),
    // Plain numbers: this is what t3-expose reads.
    listening: found.map((entry) => entry.port),
    // The same ports with what the page shows beside them.
    details: found,
    tunnels: [...tunnels.values()].map(publicTunnel),
  };
};

// --- harness lifecycle ------------------------------------------------------
//
// One shared manager backs the Agents card and the `t3-harness` CLI, so both
// report identical selections and errors. Reads never install: status and
// resolve run `mise ls` plus bounded probes only. Mutations are explicit,
// authenticated POSTs that resolve `latest` to an exact version, record it,
// verify the executable runs, and then notify T3 through a single
// provider-integration `sync()` - never a second settings writer.
//
// Long operations outlive HTTP requests: mise installs take minutes, so the
// UI polls GET /harnesses (or /status) for `inProgress`/`operationState`
// rather than holding one request. Auth status is never inferred from install
// success; it stays whatever the bounded probe reports. Under `--network
// none` the authenticated read races its budget and falls back to cached or
// cheap local facts (see the offline-safe status block above).

// The install worked, but T3 may still not be pointed at it: the settings file
// could not be written, or someone set this agent's binary path themselves.
// Say so on the row instead of letting an "Installed" toast imply otherwise.
const syncWarning = (id, sync) => {
  if (!sync) return null;
  if (sync.ok === false) {
    return `Installed, but T3's settings were not updated (${String(sync.error ?? sync.code ?? "unknown").slice(0, 160)}).`;
  }
  if ((sync.kept ?? []).some((entry) => entry.id === id)) {
    return "Installed. T3 is set to a binary path of your own for this agent, so it keeps using that one.";
  }
  return null;
};

// Install, update and uninstall take from seconds to minutes: Codex is a
// 400 MB download, and a phone on a tunnel will not hold a request open that
// long (Cloudflare cuts it at 100 s and the page reported a failure while the
// install carried on). So a POST answers as soon as the operation holds the
// lock, and the work finishes in the background. `operations` is what the page
// polls to learn how its own clicks ended; work started elsewhere (preinstall,
// `t3-harness`) shows up through the manager's inProgress facts instead.
const operations = new Map(); // "harness:claude" -> { kind, state, error, progress, ... }
const TOOLCHAIN_IDS = new Set(["go", "rust", "bun", "deno", "uv"]);
const LIFECYCLE_PATHS = { harnesses: "harness", toolchains: "toolchain", packages: "package" };
// The source control CLIs mise installs run as toolchains (the image's gh is
// not one): the same routes, queue and lock. Both come from the harness
// catalogue (getManagedTool), which every job has loaded before it runs.
const isSourceControlJob = (job) => job.target === "toolchain" && Boolean(harnessModule?.getSourceControl?.(job.id));
const lifecycleName = (target, id) =>
  (target === "harness" ? AGENTS[id]?.name : target === "toolchain" ? harnessModule?.getManagedTool?.(id)?.name
    : harnessModule?.displayName?.(id)) ?? id;

// The manager runs one operation at a time under its lock. Rather than turn a
// second click into "busy", the page's operations queue here and run in order:
// "Update all" is a row of clicks, and Install pressed while the first start is
// still installing simply waits its turn. A lock held by someone else - the
// first-start install, `t3-harness` in a terminal - is waited out the same
// way, from the front of the queue, for as long as is reasonable.
const queue = [];      // jobs not started yet, in order
let active = null;     // the job taking, or holding, the lock
const BUSY_RETRY_MS = 5000;
const BUSY_GIVE_UP_MS = 30 * 60 * 1000;
const PAST = { install: "installed", update: "updated", uninstall: "uninstalled" };
const DONE_TEXT = { install: "Installed", update: "Updated", uninstall: "Uninstalled" };

/** Only the job that owns a row reports into it; a newer request owns it next. */
const setOperation = (job, patch) => {
  const current = operations.get(job.key);
  if (current && current.token !== job.token && (current.state === "running" || current.state === "queued")) return;
  operations.set(job.key, {
    ...(current?.token === job.token ? current : {}),
    ...patch,
    kind: job.kind,
    token: job.token,
    controller: job.controller,
  });
  job.reported = true;
};

const enqueue = (job, { front = false } = {}) => {
  if (front) queue.unshift(job);
  else queue.push(job);
  setOperation(job, { state: "queued", error: null, warning: null, progress: null, queuedAt: job.queuedAt, startedAt: null, finishedAt: null });
};

/** Start the next queued job once nothing on this side holds the lock. */
const drain = () => {
  if (active || !queue.length) return;
  void runJob(queue.shift());
};

/** How a job ended: the row's state, a sentence for Recent, and nothing for a refusal nobody queued. */
const finishJob = (job, { result, sync }) => {
  const cancelled = result?.code === "cancelled";
  if (!job.reported) return;
  setOperation(job, {
    state: result?.ok ? "ok" : cancelled ? "cancelled" : "failed",
    error: result?.ok || cancelled ? null : String(result?.error ?? "failed").slice(0, 300),
    warning: result?.ok ? syncWarning(job.id, sync) : null,
    changed: result?.changed ?? null,
    message: result?.message ?? null,
    progress: null,
    finishedAt: Date.now(),
  });
  const name = lifecycleName(job.target, job.id);
  // Installs and explicit major switches change the agent's update track.
  // Recheck even after an unchanged update, repairing older persisted targets.
  if (job.target === "harness" && HARNESS_IDS.has(job.id) && result?.ok) {
    void latestCache.invalidate(`harness:${job.id}`);
    if (job.kind !== "uninstall") void latestCache.refreshOne(`harness:${job.id}`);
  }
  // An added tool is not in the scheduled check until the next status read
  // lists it; look its newest release up now.
  if (job.target === "package" && result?.ok && job.kind !== "uninstall") {
    void latestCache.refreshOne(`package:${job.id}`);
  }
  // A source control CLI joins that check the same way: it only counts once
  // installed, and the next status read would leave it waiting for the hourly pass.
  if (isSourceControlJob(job) && result?.ok) {
    if (job.kind === "uninstall") knownSourceControl.delete(job.id);
    else {
      knownSourceControl.add(job.id);
      void latestCache.refreshOne(`toolchain:${job.id}`);
    }
  }
  if (result?.ok) {
    const facts = result.harness ?? result.toolchain ?? result.package ?? null;
    const version = job.kind === "uninstall" ? null : facts?.installedVersion ?? facts?.version ?? null;
    recordEvent(`${job.target}.${result.changed === false ? "checked" : PAST[job.kind]}`,
      result.message || `${DONE_TEXT[job.kind]} ${name}${version && job.kind === "update" ? " to" : ""}`,
      result.message ? null : version);
  } else if (!cancelled) {
    recordEvent(`${job.target}.failed`, `Could not ${job.kind} ${name}`);
  }
};

/**
 * Run one job. Resolves with null as soon as it holds the lock (the work goes
 * on in the background), with `{ queued: true }` when someone else's lock sent
 * it back to wait, or with the finished `{ result, sync }` when it ended (or was
 * refused) before ever starting.
 */
const runJob = async (job) => {
  active = job;
  let manager;
  try {
    manager = await loadHarness();
  } catch (error) {
    const outcome = { result: { ok: false, code: "failed", error: String(error?.message ?? error) }, sync: null };
    finishJob(job, outcome);
    active = null;
    drain();
    return outcome;
  }
  const ops = job.target === "harness" ? manager : job.target === "package" ? manager.packages : manager.toolchains;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const options = {
    ...(job.version ? { version: job.version } : {}),
    signal: job.controller.signal,
    onStarted: () => {
      setOperation(job, { state: "running", error: null, warning: null, progress: null, startedAt: Date.now(), finishedAt: null });
      markStarted(null);
      // Let the next poll see the lock instead of the facts from before it.
      void harnessCache.invalidate().catch(() => {});
      if (isSourceControlJob(job)) void refreshSourceControl().catch(() => {});
    },
    onProgress: (progress) => {
      const op = operations.get(job.key);
      if (op?.token === job.token && op.state === "running") op.progress = progress;
    },
  };

  const work = ops[job.kind](job.id, options).then(async (result) => {
    let sync = null;
    if (result?.ok && job.target === "harness") {
      try {
        sync = await syncManagedProviders();
      } catch (error) {
        sync = { ok: false, error: String(error?.message ?? error).slice(0, 200) };
      }
    }
    // Refresh the card's facts before reporting the result, so the poll that
    // sees "ok" also sees the agent installed.
    forgetSignInState(job.id);
    try { await harnessCache.invalidate(); } catch { /* the next poll refreshes */ }
    if (isSourceControlJob(job)) {
      try { await refreshSourceControl(); } catch { /* the next poll refreshes */ }
    }
    return { result, sync };
  }, (error) => ({ result: { ok: false, code: "failed", error: String(error?.message ?? error) }, sync: null }));

  const done = work.then((outcome) => {
    const aborted = job.controller.signal.aborted;
    if (outcome.result?.code === "busy" && !aborted && Date.now() - job.queuedAt < BUSY_GIVE_UP_MS) {
      active = null;
      enqueue(job, { front: true });
      setTimeout(drain, BUSY_RETRY_MS).unref?.();
      return { queued: true };
    }
    const settled = aborted && !outcome.result?.ok
      ? { result: { ok: false, code: "cancelled", error: "cancelled" }, sync: null }
      : outcome;
    finishJob(job, settled);
    active = null;
    drain();
    return settled;
  });

  // Whichever comes first: the lock (answer now, finish in the background), or
  // the whole operation (refused before it started - a bad version - or simply
  // quick, like an uninstall).
  return Promise.race([started, done]);
};

/**
 * Install (or update to the release T3 pins) or remove Antigravity's runtime
 * through T3's installer, reporting into the row like any other job.
 */
const t3Jobs = new Map(); // key -> job, while it runs
const runT3Job = (job) => {
  t3Jobs.set(job.key, job);
  setOperation(job, { state: "running", error: null, warning: null, progress: null, startedAt: Date.now(), finishedAt: null });
  const onProgress = (progress) => {
    const op = operations.get(job.key);
    if (op?.token === job.token && op.state === "running") op.progress = progress;
  };
  const work = job.kind === "uninstall"
    ? antigravity.uninstall()
    : antigravity.install({ signal: job.controller.signal, onProgress });
  void work
    .catch((error) => ({ ok: false, code: "failed", error: String(error?.message ?? error) }))
    .then((result) => {
      t3Jobs.delete(job.key);
      const cancelled = job.controller.signal.aborted && !result?.ok;
      finishJob(job, {
        result: cancelled ? { ok: false, code: "cancelled", error: "cancelled" }
          : { ...result, ...(result?.version ? { harness: { installedVersion: result.version } } : {}) },
        sync: null,
      });
    });
};

/**
 * The id an operation is keyed and run under, or the answer refusing it. A
 * package's name comes from whoever typed it, so it is validated, refused when
 * an agent or toolchain owns it, and normalized (rg -> ripgrep) before it is
 * queued: two spellings of one tool must not queue as two jobs.
 */
const lifecycleId = async (target, rawId) => {
  const id = String(rawId ?? "").trim();
  if (target === "package") {
    const normalized = await (await loadHarness()).packages.normalize(id);
    if (!normalized.ok) return { refused: { http: 400, body: normalized } };
    return { id: normalized.id };
  }
  if (target === "harness" && T3_AGENT_IDS.has(id)) return { id };
  if (target !== "harness") await loadHarness();
  const known = target === "harness" ? HARNESS_IDS.has(id) : Boolean(harnessModule.getManagedTool(id));
  if (!known) {
    const code = target === "harness" ? "unknown-harness" : "unknown-toolchain";
    return { refused: { http: 404, body: { ok: false, code, error: `unknown ${target}: ${id}` } } };
  }
  return { id };
};

const startLifecycle = async (target, kind, input) => {
  const resolved = await lifecycleId(target, input?.id ?? input?.agent ?? "");
  if (resolved.refused) return resolved.refused;
  const { id } = resolved;
  // A version applies to installing an agent or an added tool; toolchains
  // always take mise's newest.
  const rawVersion = target === "harness" || (target === "package" && kind === "install") ? input?.version : undefined;
  const version = rawVersion === undefined || rawVersion === null || String(rawVersion).trim() === ""
    ? undefined
    : String(rawVersion).trim();

  const key = `${target}:${id}`;
  const existing = operations.get(key);
  if (existing && (existing.state === "running" || existing.state === "queued")) {
    return {
      http: 409,
      body: { ok: false, code: "busy", error: `${lifecycleName(target, id)} already has an operation ${existing.state === "queued" ? "waiting" : "running"}` },
    };
  }
  const job = { key, target, kind, id, version, token: randomBytes(6).toString("hex"), controller: new AbortController(), queuedAt: Date.now(), reported: false };
  // T3 installs Antigravity's runtime itself: no mise, no lock, nothing to
  // wait behind. Its job runs at once, beside the queue.
  if (target === "harness" && T3_AGENT_IDS.has(id)) {
    runT3Job(job);
    return { http: 202, body: { ok: true, code: "started", id, kind, target } };
  }
  if (active || queue.length) {
    enqueue(job);
    return { http: 202, body: { ok: true, code: "queued", id, kind, target } };
  }

  const first = await runJob(job);
  if (first === null) return { http: 202, body: { ok: true, code: "started", id, kind, target } };
  if (first.queued) return { http: 202, body: { ok: true, code: "queued", id, kind, target } };
  const { result, sync } = first;
  const body = {
    ok: Boolean(result?.ok),
    code: result?.code ?? "failed",
    ...(result?.changed !== undefined ? { changed: result.changed } : {}),
    ...(result?.message ? { message: result.message } : {}),
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.harness ? { harness: toPublicHarness(result.harness) } : {}),
    ...(result?.toolchain ? { toolchain: result.toolchain } : {}),
    ...(result?.package ? { package: result.package } : {}),
    ...(sync ? { sync } : {}),
  };
  return { http: lifecycleHttpStatus(result?.code ?? "failed"), body };
};

/** Take a job out of the queue, or stop the one running (its mise run included). */
const cancelLifecycle = (target, rawId) => {
  const key = `${target}:${String(rawId ?? "").trim()}`;
  const t3Job = t3Jobs.get(key);
  if (t3Job) {
    t3Job.controller.abort();
    return { http: 202, body: { ok: true, code: "cancelling" } };
  }
  const index = queue.findIndex((job) => job.key === key);
  if (index !== -1) {
    const [job] = queue.splice(index, 1);
    job.controller.abort();
    setOperation(job, { state: "cancelled", error: null, progress: null, finishedAt: Date.now() });
    return { http: 200, body: { ok: true, code: "cancelled" } };
  }
  if (active?.key === key) {
    active.controller.abort();
    return { http: 202, body: { ok: true, code: "cancelling" } };
  }
  return { http: 404, body: { ok: false, code: "not-running", error: "Nothing is running or waiting for that row." } };
};

const PLUGIN_ROUTES = ["/context/plugins", "/context/plugins/read", "/context/plugins/source", "/context/plugins/plan", "/context/plugins/apply", "/context/plugins/job", "/context/plugins/discard"];
const ROUTES = [...PLUGIN_ROUTES, ...FILES_ROUTES, ...CREDENTIAL_ROUTES, ...GATEWAY_ROUTES, "/login", "/logout", "/hello", "/status", "/pair", "/revoke", "/devices/rename", "/ports",
  "/storage/artifacts/auto", "/storage/artifacts/preview", "/storage/artifacts/clean", "/storage/versions/prune", "/storage/versions", "/storage/refresh", "/storage/clean/preview", "/storage/clean", "/storage/policy", "/storage",
  "/public-url/clear", "/public-url", "/setup-key/reveal", "/setup-key/replace", "/connect/unlink", "/connect/preferences", "/t3/restart",
  "/t3/updates/check", "/t3/update", "/ports/expose", "/ports/unexpose",
  "/auto-update", "/auto-update/policy",
  "/harnesses/install", "/harnesses/update", "/harnesses/uninstall", "/harnesses/cancel", "/harnesses/versions", "/harnesses/enable", "/harnesses",
  "/system-plugins", ...SERVICE_ROUTES,
  "/toolchains/install", "/toolchains/update", "/toolchains/uninstall", "/toolchains/cancel",
  "/auth/apikey/remove", "/auth/apikey", "/auth/use-cli", "/auth/signin", "/auth/session", "/auth/code", "/auth/cancel",
  "/source-control/signin", "/source-control/signout",
  "/providers", "/updates/check", "/context/skills/check-update", "/context/skills/link", "/context/skills/unlink", "/context/skills/auto", "/context/skills/hooks", "/context/skills/hooks/state", "/context/skills/update/preview", "/context/skills/update",
  "/packages/install", "/packages/update", "/packages/uninstall", "/packages/cancel",
  "/packages/registry", "/packages/versions", "/packages/info",
  "/context/agents-md", "/context/skills/reach", "/context/skills/read", "/context/skills/create", "/context/skills/save", "/context/skills/remove", "/context/skills/state", "/context/skills/source", "/context/skills/plan", "/context/skills/install", "/context/skills/discard", "/context/skills",
  "/context/mcp", "/context/mcp/read", "/context/mcp/create", "/context/mcp/save", "/context/mcp/remove", "/context/mcp/link", "/context/mcp/diff", "/context/mcp/adopt", "/context/mcp/parse"];

// One background pass for the opt-in auto-updater. Checks are cheap and
// always safe; installs run only when enabled, an update is known, and
// nobody has been active for the configured idle time. Provider updates go
// through the same queue/lock as button presses, one at a time; the T3 Code
// update goes through the runtime manager, staying on the selected channel.
const autoTick = async () => {
  if (autoTickRunning) return;
  autoTickRunning = true;
  try {
    const now = Date.now();
    const busy = await autoBusyReason().catch(() => "checks unavailable");
    const persist = async (patch) => {
      try {
        autoState = await AutoUpdate.writeUpdateState(await contextFs(), STATE_DIR, patch);
      } catch { autoState = { ...autoState, ...patch }; }
    };
    try {
      await AutoUpdate.checkSoftwareUpdates({ policy: autoPolicy, state: autoState, cache: latestCache, persist });
    } catch { /* next tick retries */ }
    // Skills: check tracked repository sources on their own cadence. Only
    // sources are fetched here; installs happen below once idle.
    if (autoPolicy.skills?.enabled && AutoUpdate.checkDue({ checkMinutes: autoPolicy.skills.checkMinutes, lastCheckAt: autoState.lastSkillsAttemptAt ?? autoState.lastSkillsCheckAt, now })) {
      await checkSkills({ service: skillsService, persist });
    }
    // T3 Code: ask the registry when due.
    try {
      await AutoUpdate.checkT3Updates({ policy: autoPolicy, state: autoState, check: () => runtimeManager.check(), persist });
    } catch { /* the saved attempt keeps retries on schedule */ }
    if (busy) return;
    // Providers and toolchains install independently: either can be enabled,
    // checked and installed on its own schedule while the other stays manual.
    let managerPromise = null;
    const getManager = () => (managerPromise ??= loadHarness());
    const queueUpdates = async ({ updates, idleMinutes, runField, eventName, noun }) => {
      let started = 0;
      for (const job of updates) {
        // Activity can resume mid pass; stop queueing more. Jobs already
        // queued keep the usual one-at-a-time lifecycle order.
        if (!AutoUpdate.isIdle({ idleMinutes, lastActivityAt, now: Date.now() })) break;
        const result = await startLifecycle(job.target, "update", { id: job.id });
        if (result.body?.ok) started++;
        else if (result.http !== 409) break;
      }
      if (started) {
        await persist({ [runField]: Date.now() });
        recordEvent(eventName, `Queued ${started} ${noun} update${started === 1 ? "" : "s"} after idle time`);
      }
      return started;
    };
    const softwareKinds = [
      {
        policy: autoPolicy.providers, runField: "lastProviderRunAt", eventName: "auto.providers", noun: "provider",
        load: async (manager) => {
          const { harnesses } = await manager.status({ authenticate: false });
          return { harnesses: harnesses ?? [], toolchains: null };
        },
      },
      {
        policy: autoPolicy.toolchains, runField: "lastToolchainRunAt", eventName: "auto.toolchains", noun: "tool",
        load: async (manager) => ({ harnesses: [], toolchains: await manager.toolchains.status() }),
      },
    ];
    const queued = [];
    for (const kind of softwareKinds) {
      if (!kind.policy.enabled) continue;
      if (!AutoUpdate.isIdle({ idleMinutes: kind.policy.idleMinutes, lastActivityAt, now: Date.now() })) continue;
      try {
        const manager = await getManager();
        const input = await kind.load(manager);
        // Version ordering comes from the loaded harness module: a relative
        // import would only resolve in a checkout, not in the image layout.
        const compare = harnessModule?.compareVersions;
        const updates = AutoUpdate.dueUpdates({
          ...input,
          latestFor: (key) => latestCache.get(key)?.latestVersion,
          isNewer: typeof compare === "function" ? (latest, current) => compare(latest, current) > 0 : null,
          harnessIds: HARNESS_IDS,
          skipIds: T3_AGENT_IDS,
        });
        const started = await queueUpdates({ updates, idleMinutes: kind.policy.idleMinutes, runField: kind.runField, eventName: kind.eventName, noun: kind.noun });
        if (started) queued.push(`${started} ${kind.noun} update${started === 1 ? "" : "s"}`);
      } catch { /* next tick retries */ }
    }
    if (queued.length) await persist({ lastResult: `Queued ${queued.join(" and ")}` });
    const readyForSkills = async () => autoPolicy.skills.enabled
      && AutoUpdate.isIdle({ idleMinutes: autoPolicy.skills.idleMinutes, lastActivityAt })
      && !await autoBusyReason().catch(() => "busy");
    if (await readyForSkills()) {
      try {
        await installSkills({ service: skillsService, state: autoState, persist, ready: readyForSkills, recordEvent });
      } catch {
        await persist({ lastResult: "Could not read the skill inventory for automatic updates." });
      }
    }
    // T3 Code: install the channel's release once idle. Never switches channels.
    if (autoPolicy.t3.enabled) {
      const idle = AutoUpdate.isIdle({ idleMinutes: autoPolicy.t3.idleMinutes, lastActivityAt, now: Date.now() });
      if (idle && !await autoBusyReason().catch(() => "busy")) {
        try {
          const selection = await runtimeManager.status();
          const target = selection?.releases?.[selection.channel], release = target?.version;
          const integrationUpdate = release === selection?.version && target?.patchRevision === selection.expectedPatchRevision && target.patchRevision !== selection.patchRevision;
          if (selection.supported && release && selection.version && (release !== selection.version || integrationUpdate)) {
            const result = await runtimeManager.update({ channel: selection.channel, version: release });
            if (result.http === 202) {
              await persist({ lastT3RunAt: Date.now(), lastResult: `Started T3 Code update to ${release}` });
              recordEvent("auto.t3", `Started T3 Code update to ${release}`, selection.channel);
            }
          }
        } catch { /* next tick retries */ }
      }
    }
  } finally { autoTickRunning = false; }
};

const storageHttpStatus = (result) => result.ok ? 200
  : ["busy", "stale-preview", "stale-policy"].includes(result.code) ? 409
    : ["invalid-cache", "invalid-policy", "invalid-options"].includes(result.code) ? 400 : 503;

/** Acknowledges durable operation state before a scan/native cleanup finishes. */
const startStorageWork = async (storage, kind, input) => {
  let acknowledge;
  const started = new Promise((resolve) => { acknowledge = resolve; });
  const options = { onStarted: (operation) => acknowledge({ http: 202, body: { ok: true, operation } }) };
  const done = Promise.resolve().then(() => kind === "versions"
    ? storage.trimVersions({ ...options, token: input.token, includePrevious: input.includePrevious }) : storage.clean(input.ids, { ...options, token: input.token }))
    .then((result) => {
      if (result.ok) recordEvent(kind === "versions" ? "storage.trimmed" : "storage.cleaned",
        kind === "versions" ? "Trimmed older tool versions" : "Cleared caches");
      return { http: storageHttpStatus(result), body: result };
    }).catch(() => ({ http: 503, body: { ok: false, error: "Storage cleanup could not finish. Refresh and try again." } }));
  return Promise.race([started, done]);
};

// The session cookie. Secure when the request reached us over HTTPS (directly
// or through a proxy that says so); a plain-http LAN address must still work.
// Trust the in-container router or an explicitly configured proxy. A direct
// visitor cannot choose the cookie's Secure flag through forwarding headers.
const proxyHeadersTrusted = req => trustsProxyHeaders(req, process.env.T3_TRUST_PROXY_HEADERS === "1");
const cookie = (req, mount, value, maxAge) => {
  const secure = req.socket.encrypted || forwardedProto(req.headers, { trusted: proxyHeadersTrusted(req) }) === "https";
  return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=${mount || "/"}; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
};

/**
 * The one HTML document, under a Content-Security-Policy that lets only this
 * response's scripts run. Compressed when the browser accepts it: the page
 * inlines its whole design system, and it is often fetched over a tunnel.
 */
const sendPage = async (req, res, options, render, renderBytes) => {
  const nonce = randomBytes(16).toString("base64");
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": contentSecurityPolicy(nonce),
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    // T3 Code's settings open the console in a frame on the same origin;
    // nothing else may (frame-ancestors says the same to newer browsers).
    "x-frame-options": "SAMEORIGIN",
    vary: "accept-encoding, cookie",
  };
  const accepted = String(req.headers["accept-encoding"] ?? "");
  if (renderBytes && /(?:^|,)\s*zstd\s*(?:,|$)/i.test(accepted)) {
    const html = renderBytes({ ...options, nonce });
    // Bound each encoder to a 256 KiB window and two 64K-entry match tables.
    const body = await zstd(html, { params: {
      [zlib.ZSTD_c_compressionLevel]: 7,
      [zlib.ZSTD_c_windowLog]: 18,
      [zlib.ZSTD_c_hashLog]: 16,
      [zlib.ZSTD_c_chainLog]: 16,
    } });
    return send(res, 200, body, { ...headers, "content-encoding": "zstd" });
  }
  const html = render({ ...options, nonce });
  if (/\bgzip\b/.test(accepted)) {
    return send(res, 200, await gzip(html), { ...headers, "content-encoding": "gzip" });
  }
  return send(res, 200, html, headers);
};

const wantsJson = (req) => /application\/json/.test(String(req.headers.accept ?? ""));

// Where the browser says a request came from. A page on another site, or on a
// sibling subdomain (which cookies count as the same site), can make the
// browser send a request here with its cookies; nothing that changes state is
// accepted unless it came from this origin. The in-container CLIs send no such
// header, and authenticate with the key header rather than a cookie.
const fetchSite = (req) => String(req.headers["sec-fetch-site"] ?? "");
const fromElsewhere = (req) => !["", "same-origin", "none"].includes(fetchSite(req));
const SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * Who is asking: `{ via: "key" }` for the setup key (cookie or header),
 * `{ via: "t3" }` for a T3 Code session T3 vouches for, otherwise null. A T3
 * session only counts for a state change when the browser says the request
 * came from this origin, because its cookie is not SameSite=Strict.
 */
const viewerOf = async (req, ip) => {
  for (const candidate of [cookieFrom(req), req.headers["x-t3-setup-key"]]) {
    if (candidate !== undefined && await keyGuesses.check(ip, candidate)) return { via: "key" };
  }
  if (!ACCEPT_T3_SESSIONS) return null;
  if (!SAFE_METHODS.has(req.method) && !isSameOriginRequest(req.headers, {
    encrypted: Boolean(req.socket?.encrypted),
    trusted: proxyHeadersTrusted(req),
  })) return null;
  return (await t3Sessions.verify(req.headers.cookie)) ? { via: "t3" } : null;
};

// What needs the person, counted as the console's own badges count it, for
// the T3 Code settings entry. Ports are left out: listing them is the costly
// part of a poll, and a failed publish is rare. Kept briefly, since T3 asks
// each time its settings open.
let navigationCache = { at: 0, status: null }, navigationLoading = null;
const helloStatus = () => {
  if (navigationCache.status && Date.now() - navigationCache.at < 10_000) return Promise.resolve(navigationCache.status);
  if (!navigationLoading) navigationLoading = (async () => {
    const current = await status();
    navigationCache = { at: Date.now(), status: current };
    return current;
  })().finally(() => { navigationLoading = null; });
  return navigationLoading;
};
/** Setup's navigation in one language, from the shared status snapshot. */
const helloNav = async (locale) => presentationFor(locale).model.navModel(await helloStatus(), null, null, null);

/**
 * The few words the bridge draws inside T3 Code itself, in the language of
 * the T3 page asking. The count comes in the same answer, so the label and
 * the badge agree.
 */
const bridgeLabels = (locale, attention) => {
  const { t, tn } = presentationFor(locale).i18n;
  return {
    setup: t("Setup"),
    entry: attention > 0 ? tn(attention, "Setup, {count} thing needs you", "Setup, {count} things need you") : t("Setup"),
    pages: t("Setup pages"),
    frame: t("T3 Code setup"),
    needsYou: attention > 0 ? tn(attention, "{count} thing needs you", "{count} things need you") : "",
    // T3's own words, as T3 Code translates them (its catalogs are the glossary).
    settings: t("Settings"),
    back: t("Back to Settings"),
    openTab: t("Open in a new tab"),
    retry: t("Try again"),
    slow: t("Setup is taking longer than expected"),
    slowHint: t("You can try again or open the console in a new tab."),
    pill: t("Pair a device or manage this server"),
    pillLabel: t("Open the T3 Code setup console"),
  };
};

/**
 * Work out which prefix this request arrived under, and which route it wants.
 *
 * A reverse proxy that routes by path (a Cloudflare Tunnel sending /__setup*
 * here, say) forwards the prefix intact. Requiring the operator to also declare
 * that prefix as an environment variable duplicates knowledge the request
 * already carries - and getting it wrong produced a bare "unauthorized", which
 * looks like a password problem rather than a routing one. So infer it, and
 * keep T3_SETUP_BASE_PATH only as an override.
 */
// The prefix a path-rewriting proxy declares lives in request-auth.mjs,
// with the cookie that carries the key.

const resolve = (pathname) => {
  if (BASE_PATH && (pathname === BASE_PATH || pathname.startsWith(`${BASE_PATH}/`))) {
    return { mount: BASE_PATH, route: pathname.slice(BASE_PATH.length) || "/" };
  }
  for (const route of ROUTES) {
    if (pathname === route) return { mount: "", route };
    if (pathname.endsWith(route)) {
      return { mount: pathname.slice(0, -route.length), route };
    }
  }
  // Anything else is a request for the page itself, whatever path it came in on.
  return { mount: pathname.replace(/\/+$/, ""), route: "/" };
};

const server = createServer(async (req, res) => {
  // The visitor, not the router in front of them: see client-address.mjs.
  const ip = clientAddress(req, { trustProxyHeaders: process.env.T3_TRUST_PROXY_HEADERS === "1" });
  const raw = new URL(req.url ?? "/", "http://localhost");
  const resolved = resolve(raw.pathname);
  const route = resolved.route;
  // The inferred mount wins when the prefix survived the hop; otherwise fall
  // back to a trusted proxy's prefix. Direct visitors cannot choose it.
  const mount = resolved.mount || forwardedPrefix(req.headers, { trusted: proxyHeadersTrusted(req) });
  // The page sends a cookie; the in-container CLIs send a header. Same key,
  // same comparison - so `t3-expose` and the page are the same client as far
  // as this server is concerned, and neither can act on state the other cannot.
  // A browser signed in to T3 Code may come in on that session instead.
  let viewer = null;
  try { viewer = await viewerOf(req, ip); }
  catch (error) {
    if (error.code === "login-limit") return sendJson(res, 429, { ok: false, error: error.message }, { "retry-after": "3" });
  }
  const authed = Boolean(viewer);
  // Opened inside T3 Code's settings rather than on its own.
  const embed = raw.searchParams.get("embed") === "t3";
  const host = embed && raw.searchParams.get("host") === "tab" ? "tab" : undefined;
  const layout = raw.searchParams.get("layout") === "wide" ? "wide" : "compact";

  try {
    // Don't answer asset probes with the page.
    if (route === "/" && /\.[a-z0-9]{1,5}$/i.test(raw.pathname)) {
      return sendJson(res, 404, { error: "not found" });
    }

    if (req.method === "POST" && fromElsewhere(req)) {
      return sendJson(res, 403, { error: "This request came from another site." });
    }

    // T3 Code's client asks this to learn whether the console is routed on
    // its origin, and whether this browser can open it without the key. A
    // stranger learns only that the console exists, which its own page says.
    if (req.method === "GET" && route === "/hello") {
      // A signed-in T3 Code client is someone around: auto-update waits.
      if (authed) noteActivity();
      const body = { service: "t3-setup", signedIn: authed };
      // The bridge names T3's current language, which it knows before T3's cookie does.
      const asked = raw.searchParams.get("locale");
      const helloLocale = LOCALES.includes(asked) ? asked : requestLocale(req);
      if (authed) {
        const locale = helloLocale, presentation = presentationFor(locale);
        const nav = await helloNav(locale).catch(() => presentation.model.navModel(null, null, null, null));
        Object.assign(body, { attention: nav.attention, protocol: 2, nav, icons: presentation.navIcons, palette: presentation.palette, locale, labels: bridgeLabels(locale, nav.attention) });
      } else {
        Object.assign(body, { locale: helloLocale, labels: bridgeLabels(helloLocale, 0) });
      }
      return sendJson(res, 200, body);
    }

    // The unlock form posts here. Without JavaScript it is a plain form post
    // answered with a redirect (carrying ?error=1 when the key was wrong); the
    // page's own script asks for JSON instead, so it can say so in place.
    if (req.method === "POST" && route === "/login") {
      const body = new URLSearchParams(await readBody(req));
      const params = new URLSearchParams();
      if (body.get("embed") === "t3") {
        params.set("embed", "t3");
        if (body.get("host") === "tab") {
          params.set("host", "tab");
          params.set("layout", body.get("layout") === "wide" ? "wide" : "compact");
        }
      }
      let accepted;
      try { accepted = await keyGuesses.check(ip, body.get("key")); }
      catch (error) {
        if (error.code !== "login-limit") throw error;
        if (wantsJson(req)) return sendJson(res, 429, { ok: false, error: error.message }, { "retry-after": "3" });
        return send(res, 429, error.message, { "retry-after": "3" });
      }
      if (!accepted) {
        if (wantsJson(req)) return sendJson(res, 401, { ok: false, error: "That key was not accepted." });
        params.set("error", "1");
        return send(res, 303, "", { location: `${mount}/?${params}` });
      }
      const setCookie = cookie(req, mount, encodeURIComponent(KEY), 86400);
      if (wantsJson(req)) return sendJson(res, 200, { ok: true }, { "set-cookie": setCookie });
      return send(res, 303, "", { location: `${mount}/${params.size ? '?' + params : ''}`, "set-cookie": setCookie });
    }

    // Lock console: forget this browser. Needs no key - signing out is never
    // something to refuse - and the cookie is SameSite=Strict, so another site
    // cannot do it for you either.
    if (req.method === "POST" && route === "/logout") {
      return send(res, 303, "", { location: `${mount}/`, "set-cookie": cookie(req, mount, "", 0) });
    }

    if (route === "/") {
      const locale = requestLocale(req);
      if (authed) return sendPage(req, res, { assets: ASSETS, mount, embed, host, layout, locale }, renderConsole, renderConsoleBytes);
      // The host the browser asked for, for the card's eyebrow; escaped by the template.
      // Forwarded host names require the same explicit trust as the scheme.
      const hostname = String(forwardedHost(req.headers, { trusted: proxyHeadersTrusted(req) }) ?? "").split(",")[0].trim().slice(0, 200);
      return sendPage(req, res, {
        assets: ASSETS, mount, host, hostname, layout, publicUrl: publicUrl().url, error: raw.searchParams.get("error") === "1", embed, locale,
      }, renderUnlock);
    }

    if (!authed) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    if (AutoUpdate.countsAsActivity(req)) noteActivity();

    if(req.method === "POST" && route !== "/logout" && await filesHold.active())return sendJson(res,409,{ok:false,code:"busy",error:"T3 Code is stopped briefly while Files changes a managed file. Wait for it to restart."});
    if (req.method === "POST" && runtimeModule.databaseBusy(runtimeOperation()) && !["/logout", "/t3/updates/check"].includes(route)) {
      return sendJson(res, 409, { ok: false, code: "busy", error: "T3 Code is applying an update. Try again when it is back." });
    }

    // `viewer` says how this browser got in, so the page offers Lock only
    // where locking would end something.
    if (route === "/status") return sendJson(res, 200, { ...(await status()), viewer: { via: viewer.via } });

    if (route === "/system-plugins" && req.method === "GET") return sendJson(res, 200, await pluginCatalogue());

    if (SERVICE_ROUTES.includes(route)) {
      const read = route === "/services";
      if (req.method !== (read ? "GET" : "POST")) return sendJson(res, 405, { ok: false, error: "Use the supported method for this service action." });
      try {
        let input = {};
        if (!read) { try { input = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { ok: false, error: "Send service details as a JSON object of at most 64 KiB." }); } }
        if (viewer.via === "t3" && await servicesAPI.requiresMaintenance(route, input) && !await serviceSessions.verify(req.headers.cookie)) return sendJson(res, 403, { ok: false, code: "scope", error: "System service changes need environment maintenance permission. Use a device with that permission or the Setup key." });
        return sendJson(res, 200, await servicesAPI.handle(route, input));
      } catch (error) { return sendJson(res, ["conflict", "busy", "expired", "tools-busy"].includes(error.code) ? 409 : error.code === "controller-unavailable" ? 503 : 400, { ok: false, code: error.code, field: error.field, error: error.message }); }
    }

    if (GATEWAY_ROUTES.includes(route)) {
      const read = GATEWAY_READS.includes(route);
      if (req.method !== (read ? "GET" : "POST")) return sendJson(res, 405, { ok: false, error: "Use the supported method for this gateway action." });
      try {
        if (read) return sendJson(res, 200, await gateways.handle(route));
        let input;
        try { input = JSON.parse(await readBody(req)); }
        catch (error) { return sendJson(res, error.message === "body too large" ? 413 : 400, { ok: false, code: "invalid", error: "Send gateway details as a JSON object of at most 64 KiB." }); }
        return sendJson(res, 200, await gateways.handle(route, input));
      } catch (error) { const failure = gatewayFailure(error); return sendJson(res, failure.status, failure.body); }
    }

    if (route === '/credentials' || route.startsWith('/credentials/')) {
      if (req.method !== (route === '/credentials' ? 'GET' : 'POST')) return sendJson(res, 405, { ok: false, error: 'Use the supported method for this credential action.' });
      try {
        if (route === '/credentials') return sendJson(res, 200, await credentials.handle(route));
        let input;
        try { input = JSON.parse(await readBody(req)); }
        catch (error) { return sendJson(res, error.message === 'body too large' ? 413 : 400, { ok: false, code: 'invalid', error: 'Send credential details as a JSON object of at most 64 KiB.' }); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CredentialError('Send credential details as a JSON object.');
        return sendJson(res, 200, await credentials.handle(route, input));
      } catch (error) { const failure = credentialFailure(error); return sendJson(res, failure.status, failure.body); }
    }

    if (route.startsWith("/files/")) {
      if (req.method !== (FILES_POST_ROUTES.includes(route) ? "POST" : "GET")) return sendJson(res, 405, { ok: false, code: "invalid", error: "Use the supported method for this Files action." });
      let payloadLease = false;
      try {
        if(["/files/write","/files/upload/chunk"].includes(route)){if(filesPayloads>=6){req.resume();return sendJson(res,409,{ok:false,code:"busy",error:"Files is receiving other uploads. Try again in a moment."});}filesPayloads++;payloadLease=true;}
        let input = {},bodyBuffer;
        if(route === '/files/upload/chunk') {
          if(String(req.headers['content-type']||'').split(';')[0]!=='application/octet-stream')return sendJson(res,400,{ok:false,code:'invalid',error:'Send upload chunks as application/octet-stream.'});
          const limit=8*1024*1024+64*1024;
          if(Number(req.headers['content-length'])>limit){req.resume();return sendJson(res,413,{ok:false,code:'too-large',error:'An upload chunk exceeds 8 MiB.'});}
          const chunks=[];let bytes=0;
          for await(const chunk of req){bytes+=chunk.length;if(bytes>limit)throw new Error('body too large');chunks.push(chunk);}
          bodyBuffer=Buffer.concat(chunks,bytes);input={unlock:req.headers['x-t3-files-unlock'],confirmed:req.headers['x-t3-files-confirmed']==='true'};
        } else if (req.method === "POST") {
          const limit=route==='/files/write'?5*1024*1024+64*1024:64*1024;
          try { input = JSON.parse((await readBody(req,limit)) || "{}"); }
          catch (error) { return sendJson(res, error.message === "body too large" ? 413 : 400, { ok: false, code: error.message === "body too large" ? "too-large" : "invalid", error: error.message === "body too large" ? "This Files request exceeds its size limit." : "Use a valid JSON request." }); }
          if (!input || Array.isArray(input) || typeof input !== "object") return sendJson(res, 400, { ok: false, code: "invalid", error: "Use a JSON object." });
        }
        const data = await (await loadFiles()).handle(route, { query: raw.searchParams, input, headers: req.headers, bodyBuffer });
        if (data.raw) {
          res.writeHead(data.status, data.headers);
          res.once("close", () => data.stream.destroy());
          data.stream.once("error", () => res.destroy());
          data.stream.pipe(res);
          return;
        }
        const etag = data.etag;
        if (etag && req.headers["if-none-match"] === etag) { res.writeHead(304, { ETag: etag, "Cache-Control": "private, no-cache" }); return res.end(); }
        if (etag) res.setHeader("ETag", etag);
        return sendJson(res, 200, data);
      } catch (error) { if(error.message==='body too large')return sendJson(res,413,{ok:false,code:'too-large',error:'This upload chunk exceeds its size limit.'});const failure = filesFailure(error); return sendJson(res, failure.status, failure.body); } finally { if(payloadLease)filesPayloads--; }
    }

    if (req.method === "GET" && route === "/auto-update") {
      return sendJson(res, 200, { ok: true, policy: autoPolicy, state: autoState, lastActivityAt, busy: await autoBusyReason().catch(() => null) });
    }
    if (req.method === "POST" && route === "/auto-update/policy") {
      let input;
      try { input = JSON.parse((await readBody(req)) || "{}"); }
      catch { return sendJson(res, 400, { ok: false, error: "Use a valid auto-update policy." }); }
      try {
        autoPolicy = await AutoUpdate.writePolicy(await contextFs(), STATE_DIR, input);
        recordEvent("auto.policy", (autoPolicy.providers.enabled || autoPolicy.toolchains.enabled || autoPolicy.skills.enabled || autoPolicy.t3.enabled) ? "Auto-update preferences saved" : "Auto-update turned off");
        return sendJson(res, 200, { ok: true, policy: autoPolicy });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
      }
    }

    if (route.startsWith("/storage")) {
      const storage = await loadStorage();
      if (req.method === "GET" && route === "/storage") return sendJson(res, 200, await storage.status());
      if (req.method === "GET" && route === "/storage/artifacts/auto") {
        const result = await artifacts().auto.status();
        return sendJson(res, storageHttpStatus(result), result);
      }
      if (req.method === "GET" && route === "/storage/versions") {
        const params = new URL(req.url, "http://localhost").searchParams;
        if ([...params.keys()].some((key) => key !== "includePrevious") || params.getAll("includePrevious").length > 1
          || (params.has("includePrevious") && !["true", "false"].includes(params.get("includePrevious")))) {
          return sendJson(res, 400, { ok: false, error: "Choose a valid version cleanup mode." });
        }
        return sendJson(res, 200, await storage.previewVersions({ includePrevious: params.get("includePrevious") === "true" }));
      }
      if (req.method === "POST" && route === "/storage/refresh") {
        void storage.refresh();
        return sendJson(res, 202, { ok: true, storage: storage.snapshot() });
      }
      if (req.method === "POST" && ["/storage/artifacts/auto", "/storage/artifacts/preview", "/storage/artifacts/clean", "/storage/clean", "/storage/clean/preview", "/storage/policy", "/storage/versions/prune"].includes(route)) {
        let input;
        try { input = JSON.parse((await readBody(req)) || "{}"); }
        catch { return sendJson(res, 400, { ok: false, error: "Use a valid storage request." }); }
        if (!input || typeof input !== "object" || Array.isArray(input)) return sendJson(res, 400, { ok: false, error: "Use a valid storage request." });
        if (route.startsWith("/storage/artifacts/")) {
          const { service, auto } = artifacts();
          const result = route === "/storage/artifacts/auto"
            ? await auto.save(input) : await service.run(route.split("/").at(-1), input);
          if (result.count) {
            recordEvent("storage.cleaned", "Removed " + result.count + " reviewed folders");
            void storage.refresh();
          }
          return sendJson(res, storageHttpStatus(result), result);
        }
        if (route === "/storage/policy") {
          if (Object.hasOwn(input, "policy") && (Object.keys(input).some((key) => !["policy", "revision"].includes(key))
            || !/^[a-f0-9]{64}$/.test(String(input.revision || "")))) return sendJson(res, 400, { ok: false, error: "Use a current storage preferences review." });
          const result = Object.hasOwn(input, "policy") ? await storage.setPolicy(input.policy, { expectedRevision: input.revision }) : await storage.setPolicy(input);
          return sendJson(res, storageHttpStatus(result), result);
        }
        const allowed = route === "/storage/clean" ? ["ids", "token"] : route === "/storage/clean/preview" ? ["ids"] : ["token", "includePrevious"];
        if (Object.keys(input).some((key) => !allowed.includes(key))) return sendJson(res, 400, { ok: false, error: "Unknown storage request field." });
        if (route === "/storage/clean/preview") {
          const result = await storage.previewClean(input.ids);
          return sendJson(res, storageHttpStatus(result), result);
        }
        if (route === "/storage/clean" && !/^[a-f0-9]{64}$/.test(String(input.token || ""))) {
          return sendJson(res, 400, { ok: false, error: "Review the selected caches before cleaning them." });
        }
        if (route === "/storage/versions/prune" && input.includePrevious !== undefined && typeof input.includePrevious !== "boolean") {
          return sendJson(res, 400, { ok: false, error: "Choose a valid version cleanup mode." });
        }
        if (route === "/storage/versions/prune" && !/^[a-f0-9]{64}$/.test(String(input.token || ""))) {
          return sendJson(res, 400, { ok: false, error: "Review older versions before trimming them." });
        }
        const result = await startStorageWork(storage, route === "/storage/clean" ? "caches" : "versions", input);
        return sendJson(res, result.http, result.body);
      }
      return sendJson(res, 405, { ok: false, error: "This storage action does not support that method." });
    }

    if (req.method === "GET" && route === "/harnesses") {
      try {
        const url = new URL(req.url ?? "/", "http://x");
        const only = (url.searchParams.get("id") ?? "").trim();
        const authenticate = url.searchParams.get("authenticate") !== "false"
          && url.searchParams.get("authenticate") !== "0";
        const snap = await harnessLifecycleStatus(authenticate);
        const cache = snap.cache;
        const harnesses = withLatest("harness", snap.harnesses);
        if (only) {
          const found = harnesses.find((h) => h.id === only);
          if (!found) return sendJson(res, 404, { ok: false, code: "unknown-harness", error: `unknown harness: ${only}` });
          return sendJson(res, 200, { harness: found, degraded: snap.degraded, harnessCache: cache });
        }
        return sendJson(res, 200, { harnesses, degraded: snap.degraded, harnessCache: cache });
      } catch (error) {
        return sendJson(res, 500, { error: String(error?.message ?? error) });
      }
    }
    const lifecycle = /^\/(harnesses|toolchains|packages)\/(install|update|uninstall|cancel)$/.exec(route);
    if (req.method === "POST" && lifecycle) {
      try {
        const target = LIFECYCLE_PATHS[lifecycle[1]];
        const input = JSON.parse((await readBody(req)) || "{}");
        const { http, body } = lifecycle[2] === "cancel"
          ? cancelLifecycle(target, input?.id)
          : await startLifecycle(target, lifecycle[2], input);
        return sendJson(res, http, body);
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }

    // mise's registry, for the Add a tool search: local to the mise binary,
    // read once, served compressed (it runs to a thousand tools).
    if (req.method === "GET" && route === "/packages/registry") {
      try {
        const registry = await packageRegistry();
        const gz = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
        return send(res, 200, gz ? registry.gzipped : registry.body, {
          "content-type": "application/json",
          vary: "accept-encoding",
          ...(gz ? { "content-encoding": "gzip" } : {}),
        });
      } catch (error) {
        return sendJson(res, 503, { ok: false, error: `mise could not list its registry: ${String(error?.message ?? error)}` });
      }
    }
    // Turn a T3-installed agent back on in T3 Code (Antigravity, after someone
    // switched it off there).
    if (req.method === "POST" && route === "/harnesses/enable") {
      const input = JSON.parse((await readBody(req)) || "{}");
      if (!T3_AGENT_IDS.has(String(input.id ?? ""))) return sendJson(res, 404, { ok: false, code: "unknown-harness", error: `unknown harness: ${input.id}` });
      try {
        await antigravity.enable();
        recordEvent("harness.enabled", "Turned Antigravity on in T3 Code");
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendJson(res, 502, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
      }
    }

    // An agent's releases, newest first, for "Install a specific version": each
    // with when it was published and whether mise is still holding it back.
    if (req.method === "GET" && route === "/harnesses/versions") {
      const id = String(raw.searchParams.get("id") ?? "");
      if (!HARNESS_IDS.has(id)) return sendJson(res, 404, { ok: false, code: "unknown-harness", error: `unknown harness: ${id}` });
      const manager = await loadHarness();
      const answer = await withTimeout(versionsCache(`harness:${id}`, () => manager.versions(id)), 20_000);
      if (!answer.ok) return sendJson(res, 502, { ok: false, error: String(answer.error ?? "mise did not answer").slice(0, 300) });
      return sendJson(res, 200, { ok: true, id, ...answer.value });
    }

    // A tool's releases, newest first, and where it comes from. Both ask the
    // network through mise, so they are cached and bounded.
    if (req.method === "GET" && (route === "/packages/versions" || route === "/packages/info")) {
      const manager = await loadHarness();
      const parsed = harnessModule.parseToolSpec(raw.searchParams.get("id"));
      if (!parsed.ok) return sendJson(res, 400, { ok: false, code: "invalid-tool", error: parsed.error });
      const work = route === "/packages/versions"
        ? versionsCache(`package:${parsed.id}`, () => manager.packages.versions(parsed.id))
        : infoCache(parsed.id, async () => {
          const info = await manager.packages.info(parsed.id);
          const registry = await packageRegistry().catch(() => null);
          const bins = registry?.byName.get(parsed.id)?.bins ?? [];
          // Commands the image already has. mise's shims come first on t3's
          // PATH, so an added tool takes precedence over these in terminals
          // and for agents; the sheet says so before anything is installed.
          const shadows = bins.filter((bin) => /^[\w.+-]+$/.test(bin)
            && ["/usr/local/bin", "/usr/bin", "/bin"].some((dir) => existsSync(`${dir}/${bin}`)));
          return { ...info, bins, shadows };
        });
      const answer = await withTimeout(work, 20_000);
      if (!answer.ok) return sendJson(res, 502, { ok: false, error: String(answer.error ?? "mise did not answer").slice(0, 300) });
      return sendJson(res, 200, { ok: true, id: parsed.id, ...answer.value });
    }

    // "Check for updates now": a fresh pass in the background; rows pick the
    // answers up on the next poll.
    if (req.method === "POST" && route === "/updates/check") {
      versionsCache.clear();
      void latestCache.refresh({ force: true }).catch(() => {});
      return sendJson(res, 202, { ok: true, code: "checking" });
    }

    if (req.method === "GET" && route === "/ports") {
      return sendJson(res, 200, await portsStatus());
    }
    if (req.method === "POST" && route === "/ports/expose") {
      try {
        const input = JSON.parse((await readBody(req)) || "{}");
        // A quick tunnel has nothing in front of it, so a dev database must
        // not be published by port number alone: refuse looks-like-database
        // ports unless the request says it means it.
        if (looksLikeDatabase(Number(input.port)) && input.confirmDatabase !== true) {
          return sendJson(res, 400, { error: `Port ${Number(input.port)} looks like a database. Resend with {"confirmDatabase": true} to publish it anyway.` });
        }
        return sendJson(res, 200, publicTunnel(startTunnel(input.port)));
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }
    if (req.method === "POST" && route === "/ports/unexpose") {
      try {
        const input = JSON.parse((await readBody(req)) || "{}");
        const result = stopTunnel(input.port);
        return sendJson(res, result.ok ? 200 : 404, result);
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }

    if (PLUGIN_ROUTES.includes(route)) {
      const readOnly = ["/context/plugins", "/context/plugins/read", "/context/plugins/job"].includes(route);
      if (req.method !== (readOnly ? "GET" : "POST")) return sendJson(res, 405, { ok: false, error: "Use the supported method for this plugin action." });
      const owner = createHash("sha256").update(String(req.headers["x-t3-setup-key"] || req.headers.cookie || "")).digest("hex");
      try {
        if (route === "/context/plugins") return sendJson(res, 200, await pluginsService.list());
        if (route === "/context/plugins/read") return sendJson(res, 200, await pluginsService.read(raw.searchParams.get("id")));
        if (route === "/context/plugins/job") return sendJson(res, 200, pluginsService.job(raw.searchParams.get("id"), owner));
        const input = JSON.parse((await readBody(req, 65536)) || "{}");
        if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("Send a plugin operation object."), { code: "invalid" });
        const result = route === "/context/plugins/source" ? await pluginsService.previewSource(input.source, owner)
          : route === "/context/plugins/plan" ? await pluginsService.prepare(input, owner)
          : route === "/context/plugins/apply" ? await pluginsService.apply(input.planId, owner)
          : pluginsService.discard(input.planId, owner);
        if (route === "/context/plugins/apply") recordEvent("plugins.operation", "Started a reviewed plugin operation");
        return sendJson(res, 200, result);
      } catch (error) {
        const status = { invalid: 400, missing: 404, conflict: 409, busy: 409, too_large: 413, unsupported: 403, unavailable: 503 }[error.code] || (error instanceof SyntaxError ? 400 : 500);
        return sendJson(res, status, { ok: false, code: error.code || "unavailable", error: String(error.message || "The plugin operation failed.").slice(0, 500) });
      }
    }

    // Skill discovery is on demand, never part of /status polling.
    if (req.method === "GET" && (route === "/context/skills" || route === "/context/skills/read" || route === "/context/skills/reach" || route === "/context/skills/hooks")) {
      try {
        const params = raw.searchParams;
        const result = route === "/context/skills/hooks" ? await skillsService.listHooks() : route === "/context/skills/reach" ? await skillsService.reach({ refresh: params.get("refresh") === "1" }) : route === "/context/skills/read"
          ? await skillsService.read(params.get("provider"), params.get("id"))
          : await skillsService.list(params.get("provider"), { refresh: params.get("refresh") === "1" });
        return sendJson(res, 200, result);
      } catch (error) {
        const status = { invalid: 400, missing: 404, ENOENT: 404, conflict: 409, too_large: 413, unsupported: 403 }[error?.code] || 500;
        return sendJson(res, status, { ok: false, code: error?.code || "unavailable", error: String(error?.message || "Skill discovery is unavailable.").slice(0, 300) });
      }
    }

    if (req.method === "POST" && ["/context/skills/create", "/context/skills/save", "/context/skills/remove", "/context/skills/state", "/context/skills/link", "/context/skills/unlink", "/context/skills/auto", "/context/skills/check-update", "/context/skills/source", "/context/skills/plan", "/context/skills/install", "/context/skills/discard", "/context/skills/hooks/state", "/context/skills/update/preview", "/context/skills/update"].includes(route)) {
      try {
        const input = JSON.parse((await readBody(req, 6 * 64 * 1024 + 4096)) || "{}");
        if (!input || typeof input !== "object" || Array.isArray(input)) return sendJson(res, 400, { ok: false, error: "Expected a skill operation object." });
        const result = route === "/context/skills/update/preview" ? await skillsService.previewUpdate(input.provider, input.id)
          : route === "/context/skills/update" ? await skillsService.installUpdate(input.previewId, input.planId, input.replace)
          : route === "/context/skills/hooks/state" ? await skillsService.setHook(input.id, input.revision, input.action)
          : route === "/context/skills/link" ? await skillsService.linkSource(input.provider, input.id, input.source, { autoUpdate: input.autoUpdate, allowNameMismatch: input.allowNameMismatch })
          : route === "/context/skills/unlink" ? await skillsService.unlinkSource(input.provider, input.id)
          : route === "/context/skills/auto" ? await skillsService.setSourceAuto(input.provider, input.id, input.autoUpdate)
          : route === "/context/skills/check-update" ? input.skills === undefined ? await skillsService.checkUpdate(input.provider, input.id) : await skillsService.checkUpdates(input.skills)
          : route === "/context/skills/source" ? await skillsService.previewSource(input.source)
          : route === "/context/skills/plan" ? await skillsService.planImport(input.previewId, input.skills, input.providers)
          : route === "/context/skills/install" ? await skillsService.installImport(input.previewId, input.planId, input.replace)
          : route === "/context/skills/discard" ? await skillsService.discardImport(input.previewId)
          : route === "/context/skills/create" ? await skillsService.create(input.provider, input.slug, input.content, input.target)
          : route === "/context/skills/save" ? await skillsService.save(input.provider, input.id, input.revision, input.content)
            : route === "/context/skills/state" ? await skillsService.setState(input.provider, input.id, input.stateRevision, input.enabled, input.state)
              : await skillsService.remove(input.provider, input.id, input.revision, input.removalRevision);
        credentials.invalidateUsage();
        if (!["/context/skills/check-update", "/context/skills/source", "/context/skills/update/preview", "/context/skills/plan", "/context/skills/discard"].includes(route)) recordEvent("context.saved", route === "/context/skills/update" ? "Updated a repository skill; review the installation result" : route === "/context/skills/link" ? "Linked a skill to its repository source" : route === "/context/skills/unlink" ? "Unlinked a skill source" : route === "/context/skills/auto" ? "Changed a skill's auto-update setting" : route === "/context/skills/hooks/state" ? "Changed a Codex plugin hook setting" : route === "/context/skills/install" ? "Imported local skills; review individual installation results" : route === "/context/skills/remove" ? "Removed a local skill installation" : route === "/context/skills/state" ? "Changed native skill availability" : "Saved a local skill");
        return sendJson(res, 200, result);
      } catch (error) {
        const status = { invalid: 400, missing: 404, mismatch: 409, ENOENT: 404, conflict: 409, EEXIST: 409, too_large: 413, unsupported: 403, EACCES: 403, EPERM: 403 }[error?.code] || (error instanceof SyntaxError ? 400 : 500);
        return sendJson(res, status, { ok: false, code: error?.code || "unavailable", error: String(error?.message || "The skill operation failed.").slice(0, 500) });
      }
    }

    // --- shared MCP servers ---------------------------------------------
    // Inventory per provider is on demand, never part of /status polling;
    // /status carries only redacted shared metadata and link states.
    if (req.method === "GET" && ["/context/mcp", "/context/mcp/read", "/context/mcp/diff"].includes(route)) {
      try {
        const params = raw.searchParams;
        if (route === "/context/mcp/diff") return sendJson(res, 200, await mcpService.diff(params.get("provider"), params.get("name")));
        if (route === "/context/mcp/read") {
          if (!params.get("name")) return sendJson(res, 400, { ok: false, code: "invalid", error: "Expected an MCP server name." });
          return sendJson(res, 200, await mcpService.read(params.get("name"), params.get("provider")));
        }
        if (params.get("provider")) return sendJson(res, 200, await mcpService.list(params.get("provider")));
        return sendJson(res, 200, await mcpService.status({ refresh: params.get("refresh") === "1" }));
      } catch (error) {
        const status = { invalid: 400, missing: 404, ENOENT: 404, conflict: 409, too_large: 413, unsupported: 403, EACCES: 403, EPERM: 403 }[error?.code] || 500;
        return sendJson(res, status, { ok: false, code: error?.code || "unavailable", error: String(error?.message || "MCP discovery is unavailable.").slice(0, 300) });
      }
    }

    if (req.method === "POST" && ["/context/mcp/create", "/context/mcp/save", "/context/mcp/remove", "/context/mcp/link", "/context/mcp/adopt", "/context/mcp/parse"].includes(route)) {
      try {
        const input = JSON.parse((await readBody(req, 6 * 64 * 1024 + 4096)) || "{}");
        if (!input || typeof input !== "object" || Array.isArray(input)) return sendJson(res, 400, { ok: false, error: "Expected an MCP operation object." });
        if (route === "/context/mcp/parse") {
          if (typeof input.text !== "string") return sendJson(res, 400, { ok: false, error: "Paste a server snippet as text." });
          if (Buffer.byteLength(input.text, "utf8") > 64 * 1024) return sendJson(res, 413, { ok: false, error: "That’s too long to be a server snippet." });
          return sendJson(res, 200, mcpService.parse(input.text));
        }
        if (["/context/mcp/link", "/context/mcp/adopt"].includes(route) && typeof input.providerRevision !== "string") return sendJson(res, 400, { ok: false, code: "invalid", error: "Refresh MCP servers before changing provider settings." });
        const result = route === "/context/mcp/link" ? await mcpService.setLink(input.provider, input.name, input.linked, input.sharedRevision, input.providerRevision, input.enabled)
          : route === "/context/mcp/adopt" ? await mcpService.adopt(input.provider, input.name, input.providerRevision, input.sharedRevision, input.replace)
          : route === "/context/mcp/create" ? await mcpService.create(input.server)
          : route === "/context/mcp/save" ? await mcpService.save(input.name, input.revision, input.server)
            : await mcpService.remove(input.name, input.revision);
        recordEvent("context.saved", route === "/context/mcp/link"
          ? `${input.provider} ${input.linked ? "uses" : "stopped using"} shared MCP server ${input.name}`
          : route === "/context/mcp/remove" ? "Removed a shared MCP server" : "Saved a shared MCP server");
        return sendJson(res, 200, result);
      } catch (error) {
        const status = { invalid: 400, missing: 404, ENOENT: 404, conflict: 409, EEXIST: 409, too_large: 413, unsupported: 403, EACCES: 403, EPERM: 403 }[error?.code] || (error instanceof SyntaxError ? 400 : 500);
        return sendJson(res, status, { ok: false, code: error?.code || "unavailable", error: error instanceof SyntaxError ? "Use a valid MCP operation object." : String(error?.message || "The MCP operation failed.").slice(0, 500) });
      }
    }

    // --- global instructions ----------------------------------------------
    if (req.method === "GET" && route === "/context/agents-md") {
      try {
        const params = new URL(req.url, "http://localhost").searchParams;
        if (params.has("provider")) {
          const read = await Context.readProviderAgentsMd(await contextFs(), params.get("provider"), { home: CONTEXT_HOME, env: process.env });
          return sendJson(res, read.ok ? 200 : read.code === "missing" ? 404 : 400, read);
        }
        const read = await Context.readAgentsMd(await contextFs(), STATE_DIR);
        return sendJson(res, read.error ? read.code === "too_large" ? 400 : 500 : 200, { ok: !read.error, ...read });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
      }
    }
    if (req.method === "POST" && route === "/context/agents-md") {
      try {
        // A 64 KiB Markdown file can expand sixfold as JSON (e.g. \u0001).
        // Allow encoding overhead here; decoded instruction size is validated below.
        const input = JSON.parse((await readBody(req, 6 * 64 * 1024 + 4096)) || "{}");
        const fs = await contextFs();
        credentials.invalidateUsage();
        if (input.provider !== undefined) {
          const options = { home: CONTEXT_HOME, env: process.env };
          const result = input.mode !== undefined
            ? await Context.setProviderInstructionMode(fs, STATE_DIR, input.provider, input.mode, input.sourceRevision, options)
            : await Context.writeProviderAgentsMd(fs, input.provider, input.content, input.revision, options);
          if (result.ok) recordEvent("context.saved", input.mode ? (input.mode === "none" ? `${input.provider} uses no instructions` : `${input.provider} uses ${input.mode} instructions`) : `Saved ${input.provider} global instructions`);
          return sendJson(res, result.ok ? 200 : result.code === "conflict" ? 409 : 400, result);
        }
        if (input.delete === true) {
          const result = await Context.deleteAgentsMd(fs, STATE_DIR, input.revision, { home: CONTEXT_HOME, env: process.env });
          if (!result.ok) return sendJson(res, result.code === "conflict" ? 409 : 400, { ...result, code: result.code || "invalid" });
          recordEvent("context.saved", "Deleted global AGENTS.md");
          return sendJson(res, 200, { ok: true, ...result });
        }
        const result = await Context.writeAgentsMd(fs, STATE_DIR, input.content, input.revision);
        if (!result.ok) return sendJson(res, result.code === "conflict" ? 409 : 400, { ...result, code: result.code || "invalid" });
        let only = null;
        try {
          const snap = await harnessCache.snapshotCheap();
          const installed = (snap.harnesses || []).filter((h) => h.installed).map((h) => h.id);
          if (installed.length) only = installed;
        } catch {
          // Unknown install state links everything, as before.
        }
        // Bootstrap missing links only on creation. Subsequent edits must keep
        // providers explicitly set to None disconnected.
        const reconciled = result.created
          ? await Context.reconcileAgentsMd(fs, STATE_DIR, { home: CONTEXT_HOME, env: process.env, only })
          : { ok: true, linked: [], skipped: [], error: null };
        recordEvent("context.saved", "Saved global AGENTS.md");
        return sendJson(res, 200, { ok: true, ...result, reconcile: reconciled });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: String(error?.message ?? error).slice(0, 300) });
      }
    }

    if (req.method === "GET" && route === "/providers" && raw.searchParams.get("agent") === "pi") {
      return sendJson(res, 200, await piProviders());
    }
    if (req.method === "GET" && route === "/providers") {
      const snap = await providersSnapshot();
      if (raw.searchParams.get("refresh") === "1") openCodeCredentials.invalidate();
      const saved = openCodeCredentials.snapshot();
      const rows = saved.value || [];
      const counts = new Map();
      for (const entry of rows) counts.set(entry.integration, (counts.get(entry.integration) || 0) + 1);
      return sendJson(res, 200, {
        providers: snap.list.map(({ id, name }) => ({ id, name })),
        configured: [...counts.keys()].sort(),
        credentials: { available: saved.at !== null, refreshing: saved.refreshing, stale: saved.stale, error: saved.error,
          counts: Object.fromEntries(counts) },
        cache: { at: snap.at, stale: snap.stale, source: snap.source, refreshing: snap.refreshing },
      });
    }
    if (req.method === "POST" && route === "/auth/apikey/remove") {
      try {
        const input = JSON.parse((await readBody(req)) || "{}");
        return sendJson(res, 200, await removeApiKey(input.agent, input.provider));
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }
    if (req.method === "POST" && route === "/auth/apikey") {
      try {
        const input = JSON.parse((await readBody(req)) || "{}");
        return sendJson(res, 200, await setApiKey(input.agent, input.key, input.provider, { replaceSubscription: input.replace === true }));
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error), ...(error?.code === "subscription-exists" ? { code: error.code } : {}) });
      }
    }

    if (req.method === "POST" && route === "/auth/use-cli") {
      try {
        const input = JSON.parse((await readBody(req)) || "{}");
        return sendJson(res, 200, await useCliSignIn(input.agent));
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }

    if (req.method === "POST" && route === "/auth/signin") {
      try {
        const input = JSON.parse((await readBody(req)) || "{}");
        if (input.agent === "antigravity") return sendJson(res, 200, publicSession(await startAntigravitySignin()));
        if (input.agent === "connect") return sendJson(res, 200, publicSession(startConnectLink(input.mode)));
        // gh and az: a source control CLI's device code, from the harness's catalogue.
        await loadHarness();
        if (harnessModule.getSourceControl(input.agent)) return sendJson(res, 200, publicSession(await startScmDeviceSignin(input.agent)));
        return sendJson(res, 200, publicSession(await startSignin(input.agent)));
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }

    if (route === "/auth/session") {
      const session = sessions.get(new URL(req.url ?? "/", "http://x").searchParams.get("id"));
      if (!session) return sendJson(res, 404, { error: "no such session" });
      return sendJson(res, 200, publicSession(session));
    }

    if (req.method === "POST" && route === "/auth/code") {
      const input = JSON.parse((await readBody(req)) || "{}");
      const session = sessions.get(input.id);
      if (!session) return sendJson(res, 404, { error: "no such session" });
      if (session.t3) {
        if (session.state !== "awaiting-code") return sendJson(res, 409, { error: "This sign-in is no longer waiting for a response." });
        const code = String(input.code ?? "").trim();
        const prompt = session.codePrompt;
        if (prompt && (!/^[!-~]{1,4096}$/u.test(code) || /^https?:\/\//i.test(code))) {
          return sendJson(res, 400, { error: "Paste the authorization code shown by Google." });
        }
        if (!prompt && (!/^https?:\/\//i.test(code) || code.length > 16384)) {
          return sendJson(res, 400, { error: "Paste the whole address from the browser's address bar, starting with http://127.0.0.1." });
        }
        try {
          if (prompt) await antigravity.submitSignInCode(session.flowId, prompt, code);
          else await antigravity.completeSignIn(session.flowId, code);
          if (!TERMINAL_STATES.has(session.state)) session.state = "submitted";
          session.submittedAt = Date.now();
          return sendJson(res, 200, publicSession(session));
        } catch (error) {
          return sendJson(res, 400, { error: String(error?.message ?? error).slice(0, 300) });
        }
      }
      try {
        // A carriage return, not a newline. These prompts run the terminal in
        // raw mode, where Enter arrives as CR; an LF is accepted as part of the
        // text and the prompt just sits there. The characters showed up as
        // asterisks and nothing ever happened.
        session.child.stdin.write(`${String(input.code ?? "").trim()}\r`);
        session.state = "submitted";
        session.submittedAt = Date.now();
        return sendJson(res, 200, publicSession(session));
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }

    if (req.method === "POST" && (route === "/source-control/signin" || route === "/source-control/signout")) {
      let input;
      try {
        input = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, code: "bad-request", error: "expected JSON" });
      }
      const { http, body } = await sourceControlSignIn(input, route === "/source-control/signout");
      return sendJson(res, http, body);
    }

    if (req.method === "POST" && route === "/auth/cancel") {
      const input = JSON.parse((await readBody(req)) || "{}");
      const session = sessions.get(input.id);
      if (session?.t3) {
        if (session.flowId && !TERMINAL_STATES.has(session.state)) void antigravity.cancelSignIn(session.flowId).catch(() => {});
        session.state = "cancelled";
        session.url = null;
        session.codePrompt = null;
        session.flow?.close();
      } else if (session) {
        session.state = "cancelled";
        try { session.child.kill(); } catch {}
      }
      sessionStore.settle(session);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && route === "/devices/rename") {
      let input;
      try {
        input = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, error: "Expected a device and label." });
      }
      const { http, body } = await deviceLabels.rename(input);
      if (body.ok && body.changed) recordEvent("device.renamed", `${body.label ? "Renamed" : "Restored"} ${Model.deviceName(body.session)}`);
      return sendJson(res, http, body);
    }

    if (req.method === "POST" && route === "/revoke") {
      try {
        const result = await revoke(JSON.parse((await readBody(req)) || "{}"));
        // A revoked device must not stay trusted here for the cache's half minute.
        t3Sessions.forget();
        return sendJson(res, 200, result);
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }

    if (req.method === "POST" && route === "/t3/restart") {
      if (runtimeModule.operationBusy(runtimeOperation())) return sendJson(res, 409, { ok: false, error: "Wait for the T3 Code update to finish before restarting it." });
      const input = JSON.parse((await readBody(req)) || "{}");
      const answer = restartT3(input.why === "connect" ? "to turn T3 Connect on" : null);
      return sendJson(res, answer.http, answer.body);
    }

    if (req.method === "POST" && route === "/t3/updates/check") {
      let input;
      try { input = JSON.parse((await readBody(req)) || "{}"); }
      catch { return sendJson(res, 400, { ok: false, error: "Expected a release channel." }); }
      if (input?.channel !== undefined && !["stable", "nightly"].includes(input.channel)) return sendJson(res, 400, { ok: false, error: "Choose Stable or Nightly." });
      const result = await runtimeManager.check({ channel: input?.channel });
      return sendJson(res, result.error ? 502 : 200, { ok: !result.error, ...result });
    }

    if (req.method === "POST" && route === "/t3/update") {
      let input;
      try { input = JSON.parse((await readBody(req)) || "{}"); }
      catch { return sendJson(res, 400, { ok: false, error: "Expected a release channel and version." }); }
      const result = await runtimeManager.update(input);
      return sendJson(res, result.http, result.body);
    }

    if (req.method === "POST" && route === "/connect/unlink") {
      const answer = await unlinkConnect();
      return sendJson(res, answer.http, answer.body);
    }

    if (req.method === "POST" && route === "/connect/preferences") {
      let input;
      try { input = JSON.parse((await readBody(req)) || "{}"); }
      catch { return sendJson(res, 400, { ok: false, error: "Expected a connection setting." }); }
      const answer = await connectPreferences.save(input);
      forgetConnect(answer.body.preferences);
      return sendJson(res, answer.http, answer.body);
    }

    // The key itself, for a signed-in browser to copy. Nothing new to it: one
    // signed in with T3 Code has a terminal that can read the same file.
    if (req.method === "POST" && route === "/setup-key/reveal") {
      return sendJson(res, 200, { ok: true, key: KEY, source: KEY_SOURCE });
    }

    if (req.method === "POST" && route === "/setup-key/replace") {
      const answer = replaceKey();
      // A browser that came in with the old key keeps its place with the new
      // one. One that came in on its T3 Code session gets no key cookie: it
      // stays as revocable as that session.
      const headers = answer.body.ok && viewer?.via === "key"
        ? { "set-cookie": cookie(req, mount, encodeURIComponent(KEY), 86400) }
        : {};
      return sendJson(res, answer.http, answer.body, headers);
    }

    if (req.method === "POST" && (route === "/public-url" || route === "/public-url/clear")) {
      const input = route === "/public-url" ? JSON.parse((await readBody(req)) || "{}") : {};
      const answer = await setPublicUrl(route === "/public-url/clear" ? null : input.url, { check: input.check !== false });
      return sendJson(res, answer.http, answer.body);
    }

    if (req.method === "POST" && route === "/pair") {
      const input = JSON.parse((await readBody(req)) || "{}");
      try {
        return sendJson(res, 200, await mintPairing(input));
      } catch (error) {
        return sendJson(res, 400, { error: String(error?.message ?? error) });
      }
    }

    return sendJson(res, 404, { error: "not found" });
  } catch (error) {
    return sendJson(res, 500, { error: String(error?.message ?? error) });
  }
});

// Children belong to this process: a sign-in CLI waiting on a browser, a
// tunnel. Left behind by a restart they would keep running with nothing
// tracking them - a sign-in nobody can finish, a URL nobody can stop - so
// they go when the service does, however it goes.
const stopChildren = () => {
  credentials.close();
  filesInstance?.stop();
  for (const session of sessions.values()) {
    if (!TERMINAL_STATES.has(session.state)) {
      try { session.child.kill(); } catch { /* already gone */ }
    }
  }
  for (const tunnel of tunnels.values()) {
    try { tunnel.child.kill("SIGTERM"); } catch { /* already gone */ }
  }
};
process.on("exit", stopChildren);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => process.exit(0));
}

// The setup service alone migrates legacy stores before serving requests.
try { await credentials.initialize(); }
catch { console.warn('[setup] Saved credentials need attention; open Vault to inspect the store.'); }
try { await installVaultSkill({ home: CONTEXT_HOME, env: process.env, stateFile: path.join(credentialDirectory(), 'skill.json') }); }
catch { console.warn('[setup] The t3-vault skill could not be installed; agents can still run t3-vault directly.'); }
server.listen(PORT, "0.0.0.0", () => {
  console.log(`[setup] listening on 0.0.0.0:${PORT}`);
  // Start the storage inventory when enabled. Delay the first release lookup
  // while startup downloads run and serve the saved release cache in the meantime.
  void loadStorage().then((storage) => {
    setInterval(() => {
      void artifacts().auto.tick().then(result => {
        if (result?.count) return storage.refresh();
      }).catch(() => console.warn("[setup] Scheduled development cleanup could not finish."));
    }, 60 * 60 * 1000).unref();
    if (storage.backgroundScansEnabled !== false) return storage.refresh();
  }).catch(() => {});
  void latestCache.load();
  void runtimeManager.check().catch(() => {});
  setInterval(() => { void runtimeManager.check().catch(() => {}); }, 60 * 60 * 1000).unref();
  setTimeout(() => { void latestCache.refresh().catch(() => {}); }, 30_000).unref();
  // A pass runs once the last is an hour old; looking every ten minutes keeps
  // an answer from going much past that.
  setInterval(() => { void latestCache.refresh().catch(() => {}); }, 10 * 60 * 1000).unref();
  // Smart auto-update: check on its own cadence (default every 3h per kind)
  // and install only after the configured idle time. Every five minutes.
  setTimeout(() => { void autoTick().catch(() => {}); }, 60_000).unref();
  setInterval(() => { void autoTick().catch(() => {}); }, 5 * 60 * 1000).unref();
  // Antigravity's row, warm before the first poll asks.
  setTimeout(() => { void antigravity.refresh().catch(() => {}); }, 3_000).unref();
  // How long mise holds a new release back, for "mise offers it in 21 hours".
  void loadHarness().then((manager) => manager.releaseAge()).then((ms) => { releaseAgeMs = ms; }, () => {});
});
