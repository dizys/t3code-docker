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
  const change = (file, before, after) => {
    if (typeof next[file] !== 'string' || next[file].split(before).length !== 2) throw new Error(`The agent-resources patch no longer matches ${file}. Review the upstream source before publishing this runtime.`);
    next[file] = next[file].replace(before, after);
  };
  change(files[0], 'import * as NodeFSP from "node:fs/promises";', 'import * as NodeFSP from "node:fs/promises";\nimport { linkAntigravityUserResources } from "./antigravityUserResources.ts";');
// Reviewed against v0.1.11 (59651c1761f6c63e9b6056839067066968e6a406) and
// 0.1.12-nightly.20261121.5038: linkAntigravityUserSkills became linkAntigravityUserConfig.
  // The callback form keeps the bridge's message; the bare form reports only
  // "An error occurred in Effect.tryPromise."
  change(files[0], '  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });', `  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });
  yield* Effect.tryPromise({
    try: () => linkAntigravityUserResources(geminiHome, userHome),
    catch: (cause) => authSupportError(cause instanceof Error ? cause.message : "Antigravity global instructions and MCP settings could not be linked into its T3 profile."),
  });`);
  // T3 0.1.14 (pingdotgg/t3code#47994) also links config/mcp_config.json raw.
  // Antigravity 1.5.25 still connects to servers marked disabled, so the bridge's
  // filtered snapshot stays the profile's only MCP configuration.
  // Any other quoted use is a new way of linking it and needs review.
  const rawMcp = /["'`]mcp_config\.json["'`]/;
  if (rawMcp.test(next[files[0]])) change(files[0], '  ["config", "skills.json"],\n  ["config", "mcp_config.json"],\n] as const;', '  ["config", "skills.json"],\n] as const;');
  if (rawMcp.test(next[files[0]])) throw new Error(`The agent-resources patch no longer matches ${files[0]}. Review the upstream source before publishing this runtime.`);
  change(files[1], 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";', 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";\nimport { withCursorGlobalInstructions } from "./globalInstructions.ts";');
  change(files[1], '.open({ ...input, options: { ...input.options, apiKey } })', '.open({ ...input, options: withCursorGlobalInstructions({ ...input.options, apiKey }, processEnv) })');
  return next;
}
