import assert from 'node:assert/strict';
import test from 'node:test';
import { files, patchContainerUpdates, ORGANIZATION, SUPPORT_URL } from '../docker/runtime/patches/container-updates.mjs';
import { patches } from '../docker/runtime/patches/index.mjs';

// Excerpts of upstream apps/server/src/policy/ManagedPolicy.ts.
const imports = `import { ManagedPolicyDocument, type ManagedPolicySummary } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
`;
const load = (list) => `const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const policy = yield* Option.match(devPath, {
    onSome: load,
    onNone: () =>
      readManagedPolicy(${list}).pipe(
        Effect.flatMap((found) =>
          fromDocument(found?.source ?? managedPolicyPath(platform), found?.document),
        ),
      ),
  });
  return policy;
});
`;
// Stable 0.1.11 to 0.1.13, then 0.1.14 and current Nightly, which add Grok.
const stable = imports + load('\n        platform,\n        ManagedProviders.knownDriverLabels().map(({ driver }) => driver),\n      ');
const current = imports + load('platform, [\n        ...ManagedProviders.knownDriverLabels().map(({ driver }) => driver),\n        "grok",\n      ]');
const patch = (text) => patchContainerUpdates({ [files[0]]: text })[files[0]];

test('the system policy is read through the container updates policy', () => {
  for (const source of [stable, current]) {
    const out = patch(source);
    assert.ok(out.includes('fromDocument(found?.source ?? managedPolicyPath(platform), withContainerUpdates(found?.document)),'));
    assert.ok(!out.includes('managedPolicyPath(platform), found?.document)'));
    assert.ok(out.indexOf('const withContainerUpdates') < out.indexOf('const make = Effect.gen'));
    // The dev override is a source-build test path and stays as upstream reads it.
    assert.ok(out.includes('    onSome: load,\n'));
  }
});

test('the built-in policy turns updates off and names the container', () => {
  const out = patch(current);
  assert.ok(out.includes(`organization: ${JSON.stringify(ORGANIZATION)},`));
  assert.ok(out.includes(`supportUrl: ${JSON.stringify(SUPPORT_URL)},`));
  assert.ok(out.includes('limits: { updates: { mode: "off" } },'));
  assert.ok(out.includes('schemaVersion: 1,'));
  assert.equal(ORGANIZATION, 'T3 Code Docker');
  assert.match(SUPPORT_URL, /^https:\/\/github\.com\/dizys\/t3code-docker\/blob\/main\/docs\/t3code-updates\.md$/);
});

test('a policy that cannot be decoded keeps the server unmanaged, and an administrator policy keeps its own settings', () => {
  const out = patch(current);
  assert.ok(out.includes('Option.getOrUndefined(decodeContainerUpdatesPolicy(containerUpdatesPolicy))'));
  assert.match(out, /\.\.\.document,\n\s+limits: \{\n\s+\.\.\.document\.limits,\n\s+updates: \{ \.\.\.document\.limits\?\.updates, mode: "off" as const \},/);
});

test('drifted upstream source is refused', () => {
  const drifted = [
    current.replace('found?.document)', 'found.document)'),
    current.replace('const make = Effect.gen(function* () {', 'const make = Effect.fnUntraced(function* () {'),
    current + load('platform, []'),
    current.replace('import * as Option from "effect/Option";\n', ''),
    current.replace('import * as Schema from "effect/Schema";\n', 'import type * as Schema from "effect/Schema";\n'),
    current.replace('{ ManagedPolicyDocument, type', '{ type ManagedPolicyDocument, type'),
    current.replace('{ ManagedPolicyDocument, type', '{ ManagedPolicyDocument as PolicySchema, type'),
    current.replace('{ ManagedPolicyDocument, type', '{ PolicySchema as ManagedPolicyDocumentAlias, type'),
  ];
  for (const source of drifted) {
    assert.throws(() => patch(source), /container-updates patch no longer matches apps\/server\/src\/policy\/ManagedPolicy\.ts/);
  }
  assert.throws(() => patchContainerUpdates({}), /container-updates patch no longer matches/);
});

test('the patch is registered and does not touch other files', () => {
  const entry = patches.find((patch) => patch.name === 'container-updates');
  assert.ok(entry);
  assert.deepEqual(entry.files, ['apps/server/src/policy/ManagedPolicy.ts']);
  const other = { 'apps/server/src/other.ts': 'unchanged' };
  assert.deepEqual(Object.keys(patchContainerUpdates({ ...other, [files[0]]: current })).sort(), [files[0], 'apps/server/src/other.ts'].sort());
});
