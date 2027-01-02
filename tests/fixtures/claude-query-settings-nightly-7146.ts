// Upstream v0.1.19-nightly.20270101.7146 at afed833cbc84ee56883b998e7a1826ce3c8f8458.
  const autoCompactWindow =
    input.settings?.autoCompactWindow === undefined || input.settings.autoCompactWindow.length === 0
      ? undefined
      : input.settings.autoCompactWindow;
  const compactQuerySettings =
    autoCompactWindow === undefined
      ? querySettings
      : ({
          ...(typeof querySettings === "object" && querySettings !== null ? querySettings : {}),
          autoCompactWindow: Number(autoCompactWindow),
        } as ClaudeSdkSettings);
  // Claude Code expands a bare alias to its own model, so a custom model with an alias's name
  // pins the alias to itself.
  const aliasOverrideEnv =
    compiledSelection.pinnedAlias === undefined
      ? undefined
      : {
          [`ANTHROPIC_DEFAULT_${compiledSelection.pinnedAlias.toUpperCase()}_MODEL`]:
            compiledSelection.pinnedAlias,
        };
  // A captain has no ToolSearch tool. Unless the setting is off, Claude tells the fork of a chat
  // that had it that the captain's tools are gone.
  const toolSearchOverride = input.captain ? "false" : input.toolSearchOverride;
  // A settings file path cannot take extra keys, so it goes through unchanged.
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
        } as ClaudeSdkSettings);
