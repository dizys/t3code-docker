export const files = [
  "packages/shared/src/nodeRuntime.ts",
  "apps/server/src/provider/antigravityAuthSupport.ts",
];

export function patchAntigravityRuntime(source) {
  const next = { ...source };
  const change = (file, before, after) => {
    if (typeof next[file] !== "string" || next[file].split(before).length !== 2) {
      throw new Error(`The Antigravity runtime patch no longer matches ${file}. Review the upstream source before publishing.`);
    }
    next[file] = next[file].replace(before, after);
  };

  // Login-shell PATH can prefer a Mise shim with no selected Node version, so
  // Antigravity on Linux uses the image's own Node. Upstream resolves Node one
  // of two ways depending on the release: the first PATH match, or every match
  // checked in order. Exactly one form must be present.
  const envLine = "  const env = environment ?? (yield* HostProcess.Environment);\n";
  const preamble = `  const hostEnv = yield* HostProcess.Environment;
  const env = environment ?? hostEnv;
  const infraNode = hostEnv.T3_INFRA_NODE;
  const imageNode =
    platform === "linux" &&
    (feature === "Antigravity" || feature === "Antigravity sign-in") &&
    infraNode !== undefined && path.isAbsolute(infraNode)
      ? infraNode
      : undefined;
`;
  const firstMatch = `${envLine}  const resolvedNodePath = yield* resolveCommandPath(platform === "win32" ? "node.exe" : "node", {`;
  const everyMatch = `${envLine}  const matches = yield* resolveCommandPaths(platform === "win32" ? "node.exe" : "node", {`;
  const layouts = [firstMatch, everyMatch].filter((before) => typeof next[files[0]] === "string" && next[files[0]].split(before).length === 2);
  if (layouts.length !== 1) {
    throw new Error(`The Antigravity runtime patch no longer matches ${files[0]}. Review the upstream source before publishing.`);
  }
  if (layouts[0] === firstMatch) {
    change(files[0], firstMatch, `${preamble}  const defaultCommand = platform === "win32" ? "node.exe" : "node";
  const resolvedNodePath = yield* resolveCommandPath(imageNode ?? defaultCommand, {`);
  } else {
    // An absolute path is not a PATH search, so offer it as the only match.
    // The checks that follow still reject it if it is the app itself.
    change(files[0], everyMatch, `${preamble}  const matches = imageNode !== undefined ? [imageNode] : yield* resolveCommandPaths(platform === "win32" ? "node.exe" : "node", {`);
  }

  change(files[1], '  "ELECTRON_RUN_AS_NODE",', `  "ELECTRON_RUN_AS_NODE",
  // These children do not receive the server's launcher IPC socket.
  "NODE_CHANNEL_FD",
  "NODE_CHANNEL_SERIALIZATION_MODE",`);
  return next;
}
