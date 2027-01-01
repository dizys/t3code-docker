// Executable and credential probes.
//
// These are the only subprocesses the manager runs that are not mise itself.
// They are bounded, read-only, and never install anything; their whole job is
// to turn "a path exists" into the facts the console and T3 need - an exact
// running version and an authenticated/not/unknown verdict.
import path from "node:path";
import {readEnv} from './mise.mjs';
import { jsonFromChatter } from './chatter-json.mjs';

/** Run the harness's version flag and extract a concrete version. */
export async function probeVersion(ctx, entry, executable) {
  if (!executable) return { ok: false, version: null, error: "no executable" };
  const result = await ctx.run([executable, ...entry.versionArgs], {
    env: readEnv(ctx.env),
    cwd: ctx.home,
    timeoutMs: ctx.timeouts.probe,
  });
  const output = `${result.stdout}\n${result.stderr}`.trim();
  const match = new RegExp(entry.versionPattern).exec(output);
  const version = match?.[1] ?? null;
  if (result.error || result.code !== 0 || !version) {
    return {
      ok: false,
      version,
      error: result.error || firstLine(output) || `exited with code ${result.code}`,
    };
  }
  return { ok: true, version, error: null };
}

// Shared with setup and diagnostics, including the native list schema.
export { openCodeMajor, parseAuthList as parseOpenCodeAuthList, storedCredentials as openCodeStoredCredentials,
  storedIntegrationIds as openCodeStoredIntegrationIds, hasStoredCredentials as openCodeHasStoredCredentials } from './opencode-auth.mjs';
import { openCodeMajor, parseAuthList, hasStoredCredentials, readLegacyAuth } from './opencode-auth.mjs';
import { parsePiModelList } from './pi-auth.mjs';

/** Which credential sources exist for a harness: environment keys and files. */
export async function credentialSurface(ctx, entry) {
  const env = entry.credentials.env.filter((key) => Boolean(ctx.env[key]?.trim?.()));
  const paths = [];
  for (const relative of entry.credentials.paths) {
    const absolute = path.join(ctx.home, relative);
    if (await ctx.fs.exists(absolute)) paths.push(absolute);
  }
  return { present: env.length > 0 || paths.length > 0, env, paths };
}

/**
 * Sign-in verdict. `null` is a real answer: it means the question could not be
 * answered from a file or a bounded probe, and must not be read as "signed in".
 */
export async function detectAuth(ctx, entry, { executable, runnable, version = null }) {
  switch (entry.auth) {
    case "claude": {
      if (hasEnv(ctx, "ANTHROPIC_API_KEY") || hasEnv(ctx, "CLAUDE_CODE_OAUTH_TOKEN")) return true;
      if (!runnable) return false;
      const result = await probeCommand(ctx, executable, ["auth", "status", "--json"]);
      const parsed = parseJson(result.combined);
      if (parsed && typeof parsed.loggedIn === "boolean") return parsed.loggedIn;
      return null;
    }
    case "codex": {
      if (!runnable) return false;
      const result = await probeCommand(ctx, executable, ["login", "status"]);
      const text = result.combined;
      if (/not logged in/i.test(text)) return false;
      if (result.error || result.code !== 0) return null;
      if (/logged in/i.test(text)) return true;
      // Codex 0.164 calls API-key auth "configured": the status command
      // confirms the local credential, not whether the API will accept it.
      // Older versions called this same state "Logged in using an API key".
      if (/^API key configured - .+$/m.test(text)) return true;
      return null;
    }
    case "opencode": {
      const major = openCodeMajor(version);
      if (major === null) return null;
      if (major >= 2) {
        if (!runnable) return false;
        const result = await probeCommand(ctx, executable, ["auth", "list", "--format", "json", "--standalone"]);
        if (result.error || result.code !== 0) return null;
        try { return hasStoredCredentials(parseAuthList(result.stdout)); } catch { return null; }
      }
      try { return Object.keys(await readLegacyAuth({ home: ctx.home, env: ctx.env, io: ctx.fs })).length > 0; }
      catch { return null; }
    }
    case "grok": {
      if (hasEnv(ctx, "XAI_API_KEY")) return true;
      if (!runnable) return false;
      const result = await probeCommand(ctx, executable, ["models"]);
      const text = result.combined;
      if (/you are logged in|using XAI_API_KEY/i.test(text)) return true;
      if (/not authenticated|not logged in/i.test(text)) return false;
      return null;
    }
    case "cursor": {
      if (!runnable) return false;
      const result = await probeCommand(ctx, executable, ["status", "--format", "json"]);
      const parsed = parseJson(result.combined);
      if (parsed && typeof parsed.isAuthenticated === "boolean") return parsed.isAuthenticated;
      return null;
    }
    case "muse": {
      // Muse has no read-only login-status command. Its model catalogue also
      // works while signed out. A saved credential does not prove sign-in.
      const file = path.join(ctx.home, entry.credentials.paths[0]);
      if (!(await ctx.fs.exists(file))) return false;
      try {
        const parsed = JSON.parse(await ctx.fs.readFile(file, "utf8"));
        const credential = parsed?.providers?.meta;
        return credential && Object.keys(credential).length ? null : false;
      } catch {
        return null;
      }
    }
    case "copilot": {
      // No read-only status command, and T3 Code drops the container's GitHub
      // tokens before it starts Copilot, so they say nothing about its sign-in.
      return null;
    }
    case "fx": {
      const result = await probeCommand(ctx, executable, ["status", "--json"]);
      if (result.error || result.code !== 0) return null;
      const auth = parseJson(result.stdout)?.auth;
      return typeof auth === "string" && auth ? auth !== "missing" : null;
    }
    case "kiro": {
      const result = await probeCommand(ctx, executable, ["whoami", "--format", "json"]);
      // An IAM Identity Center sign-in adds a plain-text profile after the JSON.
      const identity = parseJson(result.stdout.trimStart().split("\n", 1)[0]);
      if (result.error || !identity || typeof identity !== "object") return null;
      if (typeof identity.accountType === "string") return Boolean(identity.accountType);
      if (Object.hasOwn(identity, "account")) return Boolean(identity.account);
      return null;
    }
    case "pi": {
      // Pi has no sign-in status command before 0.84.1, and that one needs a
      // provider. Its model list covers every source: saved keys, /login
      // subscriptions, the environment, models.json and extensions. T3 Code
      // uses the same list to decide Pi can start a turn. Offline, so the
      // probe never refreshes Pi's model catalogue.
      if (!runnable) return false;
      const result = await probeCommand(ctx, executable, ["--list-models"], { PI_OFFLINE: "1" });
      if (result.error) return null;
      return parsePiModelList(result.combined).available;
    }
    default:
      return null;
  }
}

function hasEnv(ctx, key) {
  return Boolean(ctx.env[key]?.trim?.());
}

async function probeCommand(ctx, executable, args, env = null) {
  const result = await ctx.run([executable, ...args], {
    env: readEnv(env ? { ...ctx.env, ...env } : ctx.env),
    cwd: ctx.home,
    timeoutMs: ctx.timeouts.probe,
  });
  return { ...result, combined: `${result.stdout}\n${result.stderr}` };
}

function parseJson(text) {
  return jsonFromChatter(text);
}

function firstLine(text) {
  return String(text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}
