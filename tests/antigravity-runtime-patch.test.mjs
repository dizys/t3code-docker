import assert from 'node:assert/strict';
import test from 'node:test';
import { files, patchAntigravityRuntime } from '../docker/runtime/patches/antigravity-runtime.mjs';

// Excerpts of upstream packages/shared/src/nodeRuntime.ts around Node resolution.
const head = `  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = environment ?? (yield* HostProcess.Environment);
`;
// Stable 0.1.13 through nightly 20261130.5465: the first PATH match.
const firstMatch = `${head}  const resolvedNodePath = yield* resolveCommandPath(platform === "win32" ? "node.exe" : "node", {
    env: platform === "win32" ? { ...env, PATHEXT: ".EXE" } : env,
  }).pipe(Effect.provideService(CommandResolutionCache, new Map()));
`;
// Nightly 20261130.5479 onward: every PATH match, checked in order.
const everyMatch = `${head}  const matches = yield* resolveCommandPaths(platform === "win32" ? "node.exe" : "node", {
    env: platform === "win32" ? { ...env, PATHEXT: ".EXE" } : env,
    until: () => false,
  });
`;
const auth = 'const STRIPPED = [\n  "ELECTRON_RUN_AS_NODE",\n];\n';
const patch = runtime => patchAntigravityRuntime({ [files[0]]: runtime, [files[1]]: auth });
const imageNode = `  const infraNode = hostEnv.T3_INFRA_NODE;
  const imageNode =
    platform === "linux" &&
    (feature === "Antigravity" || feature === "Antigravity sign-in") &&
    infraNode !== undefined && path.isAbsolute(infraNode)
      ? infraNode
      : undefined;
`;

test('first-match layout resolves the image Node for Antigravity on Linux', () => {
  const out = patch(firstMatch)[files[0]];
  assert.ok(out.includes(imageNode));
  assert.ok(out.includes('  const env = environment ?? hostEnv;\n'));
  assert.ok(out.includes('yield* resolveCommandPath(imageNode ?? defaultCommand, {'));
  assert.ok(!out.includes('(yield* HostProcess.Environment);'));
});

test('every-match layout offers the image Node as the only candidate', () => {
  const out = patch(everyMatch)[files[0]];
  assert.ok(out.includes(imageNode));
  assert.ok(out.includes('const matches = imageNode !== undefined ? [imageNode] : yield* resolveCommandPaths(platform === "win32" ? "node.exe" : "node", {'));
  assert.ok(out.includes('    until: () => false,\n'));
});

test('both layouts strip the launcher IPC variables from Antigravity children', () => {
  for (const runtime of [firstMatch, everyMatch]) {
    assert.match(patch(runtime)[files[1]], /"ELECTRON_RUN_AS_NODE",\n.*\n  "NODE_CHANNEL_FD",\n  "NODE_CHANNEL_SERIALIZATION_MODE",/);
  }
});

test('an unknown layout, or one that matches both forms, is refused', () => {
  for (const runtime of [head, firstMatch + everyMatch, firstMatch.replace('resolveCommandPath(', 'resolveNode(')]) {
    assert.throws(() => patch(runtime), /Antigravity runtime patch no longer matches packages\/shared\/src\/nodeRuntime\.ts/);
  }
});
