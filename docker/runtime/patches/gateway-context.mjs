export const files = [
  'packages/contracts/src/server.ts',
  'apps/server/src/ws.ts',
];
export const optionalFiles = ['apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts', 'apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts'];
export const creates = ['apps/server/src/provider/GatewayModelContext.ts'];
export const assets = [new URL('./gateway-context.ts', import.meta.url)];
import { readFileSync } from 'node:fs';

export function patchGatewayContext(source) {
  const adapterFiles = optionalFiles.filter(file => Object.hasOwn(source, file));
  if (adapterFiles.length !== 1) throw new Error(`The gateway-context patch no longer matches ${optionalFiles[0]}. Review the upstream source before publishing this runtime.`);
  const [adapterFile] = adapterFiles;
  const next = { ...source };
  const change = (file, before, after) => {
    if (typeof next[file] !== 'string' || next[file].split(before).length !== 2) throw new Error(`The gateway-context patch no longer matches ${file}. Review the upstream source before publishing this runtime.`);
    next[file] = next[file].replace(before, after);
  };
  change(adapterFile, 'import * as DocumentText from "../../provider/DocumentText.ts";',
    'import { applyClaudeGatewayContext, claudeGatewayContextKey } from "../../provider/GatewayModelContext.ts";\nimport * as DocumentText from "../../provider/DocumentText.ts";');
  // Stable and Nightly differ in alias and explicit-compaction environment flags.
  // Match one complete reviewed initializer, retaining its flag precedence.
  const settingsVariants = [`  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    input.toolSearchOverride === undefined || typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: { ...compactQuerySettings?.env, ENABLE_TOOL_SEARCH: input.toolSearchOverride },
        } as ClaudeSdkSettings);`,
  `  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    (input.toolSearchOverride === undefined && aliasOverrideEnv === undefined) ||
    typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: {
            ...compactQuerySettings?.env,
            ...aliasOverrideEnv,
            ...(input.toolSearchOverride === undefined
              ? {}
              : { ENABLE_TOOL_SEARCH: input.toolSearchOverride }),
          },
        } as ClaudeSdkSettings);`,
  // Reviewed against v0.1.10-nightly.20261113.4616 (59e64eef881632a23f89c4138bcf37f23d92bf93).
  `  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    (input.toolSearchOverride === undefined &&
      aliasOverrideEnv === undefined &&
      autoCompactWindow === undefined) ||
    typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: {
            ...compactQuerySettings?.env,
            ...aliasOverrideEnv,
            // Claude Code ranks this env var above the autoCompactWindow setting.
            ...(autoCompactWindow === undefined
              ? {}
              : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: autoCompactWindow }),
            ...(input.toolSearchOverride === undefined
              ? {}
              : { ENABLE_TOOL_SEARCH: input.toolSearchOverride }),
          },
        } as ClaudeSdkSettings);`,
  // Nightly 7146 resolves the captain override before constructing the settings.
  `  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    (toolSearchOverride === undefined &&
      aliasOverrideEnv === undefined &&
      autoCompactWindow === undefined) ||
    typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: {
            ...compactQuerySettings?.env,
            ...aliasOverrideEnv,
            // Claude Code ranks this env var above the autoCompactWindow setting.
            ...(autoCompactWindow === undefined
              ? {}
              : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: autoCompactWindow }),
            ...(toolSearchOverride === undefined ? {} : { ENABLE_TOOL_SEARCH: toolSearchOverride }),
          },
        } as ClaudeSdkSettings);`];
  const matching = settingsVariants.filter(before => next[adapterFile].includes(before));
  if (matching.length !== 1) throw new Error(`The gateway-context patch no longer matches ${adapterFile}. Review the upstream source before publishing this runtime.`);
  const before = matching[0];
  change(adapterFile, before, `  const gatewayQuerySettings = applyClaudeGatewayContext(
    input.environment, compiledSelection.apiModelId, compactQuerySettings,
  ) as typeof compactQuerySettings;
` + before.replaceAll('compactQuerySettings', 'gatewayQuerySettings'));
  // A live model switch keeps the process, so it must keep the same
  // process-scoped gateway limits. 0.1.18-nightly.20261222.6600 folded the
  // live-switch guard into one canReuse condition; the guard is the same.
  const guards = [
    '            canApplyClaudeSelectionLive(existing.selection, compiledSelection) &&',
    '              (canApplyClaudeSelectionLive(existing.selection, compiledSelection) &&',
  ].filter(guard => next[adapterFile].includes(guard));
  if (guards.length !== 1) throw new Error(`The gateway-context patch no longer matches ${adapterFile}. Review the upstream source before publishing this runtime.`);
  const indent = guards[0].match(/^ */)[0].length + (guards[0].trimStart().startsWith('(') ? 1 : 0);
  change(adapterFile, guards[0], `${guards[0]}
${' '.repeat(indent)}claudeGatewayContextKey(adapterOptions.environment, existing.selection.apiModelId) ===
${' '.repeat(indent + 2)}claudeGatewayContextKey(adapterOptions.environment, compiledSelection.apiModelId) &&`);
  // Reviewed against v0.1.11 (59651c1761f6c63e9b6056839067066968e6a406) and
  // 0.1.12-nightly.20261121.5038: upstream dropped customModelCapabilityOverrides.
  change(files[0], '  threadFind: Schema.optionalKey(Schema.Boolean),',
    '  threadFind: Schema.optionalKey(Schema.Boolean),\n  gatewayModelLimits: Schema.optionalKey(Schema.Boolean),');
  change(files[1], '          threadFind: true,',
    '          threadFind: true,\n          gatewayModelLimits: true,');
  next[creates[0]] = readFileSync(assets[0], 'utf8');
  return next;
}
