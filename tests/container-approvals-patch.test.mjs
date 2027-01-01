import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalsFile, approvalsSource, files, patchContainerApprovals } from '../docker/runtime/patches/container-approvals.mjs';
import { createdFiles, patches } from '../docker/runtime/patches/index.mjs';

// Excerpts of upstream 0.1.18 and 0.1.19-nightly.20270101.7124, which match here.
const [server, requests, openCode, projections, sink, threads, activation, ids] = files;
const source = {
  [server]: 'import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";\nimport * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";\nimport * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";\nconst layer = Layer.mergeAll(\n  ProviderUsageLimitsIngestion.layer,\n  layerProviderInstallationRefresh,\n);\n',
  [requests]: 'import * as ProjectionStore from "./ProjectionStore.ts";\n          const session = yield* sessions.get(input.providerSessionId);\n          yield* session.value.respondToRuntimeRequest({});\n',
  [openCode]: '        const environment = {\n          ...options.environment,\n          ...ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy),\n        };\n',
  [projections]: '  readonly getThreadRecords: <\n  readonly getRuntimeRequest: (\n  readonly getNextTurnItemOrdinal: (\n orchestration_v2_projection_provider_threads',
  [sink]: 'export class EventSinkV2 extends\n    readonly guardPendingRequestCancellations?: boolean;',
  [threads]: 'export const ACTIVE_RUN_STATUSES = [\nexport function isActiveRun(\nexport function latestActiveRun(',
  [activation]: 'export const forkParked = <A>\nexport const withoutParentSpan = <A>',
  [ids]: '  readonly approvalNode: (\n  readonly approvalTurnItem: (\nexport class IdAllocatorV2 extends',
};

test('the approval server joins T3 Code, and its answers stay out of agent sessions', () => {
  const before = structuredClone(source), out = patchContainerApprovals(source);
  assert.deepEqual(source, before);
  assert.equal(out[approvalsFile], approvalsSource);
  assert.match(out[server], /^import \* as ContainerApprovals from "\.\/orchestration-v2\/containerApprovals\.ts";$/m);
  assert.match(out[server], /ContainerApprovals\.layer\.pipe\([\s\S]*RuntimeLayer\.layerEventSink[\s\S]*ProviderUsageLimitsIngestion\.layer/);
  assert(out[requests].indexOf('if (isContainerApproval(input.requestId)) return;') < out[requests].indexOf('sessions.get(input.providerSessionId)'));
  assert.deepEqual(Object.keys(out).filter(file => out[file] !== source[file]).sort(), [approvalsFile, openCode, requests, server].sort());
  assert.match(out[openCode], /runtimePolicyEnvironment\(input\.runtimePolicy\),\n {10}T3CODE_THREAD_ID: input\.threadId,\n {8}\};/);
});

test('upstream drift in anything the module uses stops the build', () => {
  for (const file of files) {
    assert.throws(() => patchContainerApprovals({ ...source, [file]: '' }), /no longer matches/, file);
    assert.throws(() => patchContainerApprovals({ ...source, [file]: undefined }), /no longer matches/, file);
  }
  for (const file of [server, requests, openCode]) assert.throws(() => patchContainerApprovals({ ...source, [file]: source[file] + source[file] }), /no longer matches/);
  assert.throws(() => patchContainerApprovals({ ...source, [server]: source[server].replace('as ProjectionStoreV2 from', 'as Renamed from') }), /no longer matches/);
  assert.throws(() => patchContainerApprovals({ ...source, [approvalsFile]: '' }), /already exists/);
});

test('it is registered, and only listens on a private socket inside the container', () => {
  const entry = patches.find(patch => patch.name === 'container-approvals');
  assert.deepEqual(entry.creates, [approvalsFile]); assert(createdFiles.includes(approvalsFile)); assert.equal(entry.assets.length, 1);
  assert.match(approvalsSource, /if \(!folder\?\.startsWith\("\/"\)\) return;/); assert.match(approvalsSource, /chmodSync\(socket, 0o600\)/);
  assert.doesNotMatch(approvalsSource, /listen\((?:\d|port)/);
});
