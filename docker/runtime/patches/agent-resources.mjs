import { readFileSync } from 'node:fs';
export const files = ['apps/server/src/provider/antigravityAuthSupport.ts', 'packages/provider-cursor/src/server/driver.ts'];
export const creates = ['apps/server/src/provider/antigravityUserResources.ts', 'packages/provider-cursor/src/server/globalInstructions.ts'];
export const assets = [new URL('./antigravity-user-resources.ts', import.meta.url), new URL('./cursor-global-instructions.ts', import.meta.url)];
export function patchAgentResources(source) {
  const next = { ...source };
  for (let i = 0; i < creates.length; i++) {
    if (Object.hasOwn(next, creates[i])) throw new Error('An agent resource bridge already exists upstream. Review it before publishing.');
    next[creates[i]] = readFileSync(assets[i], 'utf8');
  }
  const mismatch = file => new Error(`The agent-resources patch no longer matches ${file}. Review the upstream source before publishing this runtime.`);
  const change = (file, before, after) => {
    if (typeof next[file] !== 'string' || next[file].split(before).length !== 2) throw mismatch(file);
    next[file] = next[file].replace(before, after);
  };
  change(files[0], 'import * as NodeFSP from "node:fs/promises";', 'import * as NodeFSP from "node:fs/promises";\nimport { linkAntigravityUserResources } from "./antigravityUserResources.ts";');
  const auth = next[files[0]];
  const legacy = '  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });';
  const synced = `  yield* linkAntigravityUserConfig({
    profileDirectory: geminiHome,
    userHome,
    platform,
    linkSkillDirectories: skillsSync !== "synced",
  });`;
  if (auth.split('yield* linkAntigravityUserConfig(').length !== 2) {
    throw mismatch(files[0]);
  }
  const call = auth.includes(synced) ? synced : legacy;
  change(files[0], call, `${call}
  yield* Effect.tryPromise({
    try: () => linkAntigravityUserResources(geminiHome, userHome),
    catch: (cause) => authSupportError(cause instanceof Error ? cause.message : "Antigravity global instructions and MCP settings could not be linked into its T3 profile."),
  });`);
  // Newer releases sync skills separately. Only the filtered bridge may supply MCP servers.
  const rawMcp = /mcp_config\.json["'`]/;
  if (rawMcp.test(auth)) {
    const declaration = "const antigravityUserConfigFiles = [\n";
    const current = next[files[0]];
    const start = current.indexOf(declaration);
    const end = start < 0 ? -1 : current.indexOf("\n] as const;", start) + 1;
    const entry = '  ["config", "mcp_config.json"],\n';
    if (start < 0 || end <= start || current.slice(start, end).split(entry).length !== 2) throw mismatch(files[0]);
    next[files[0]] = current.slice(0, start) + current.slice(start, end).replace(entry, "") + current.slice(end);
  }
  if (rawMcp.test(next[files[0]])) throw mismatch(files[0]);
  change(files[1], 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";', 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";\nimport { withCursorGlobalInstructions } from "./globalInstructions.ts";');
  change(files[1], '.open({ ...input, options: { ...input.options, apiKey } })', '.open({ ...input, options: withCursorGlobalInstructions({ ...input.options, apiKey }, processEnv) })');
  return next;
}
