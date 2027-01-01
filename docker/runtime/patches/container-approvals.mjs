// t3-vault asks before it uses a credential marked "Ask before use". An agent's
// own client can't carry that question: OpenCode's has no approval cards, and
// Codex answers other servers' questions itself in Full Access. So T3 Code
// records the request in the thread, and its clients show their usual card.
import { readFileSync } from "node:fs";

const serverFile = "apps/server/src/server.ts";
const requestsFile = "apps/server/src/orchestration-v2/RuntimeRequestService.ts";
const openCodeFile = "packages/provider-opencode/src/server/adapter.ts";
// The module below compiles without type checks, so each thing it calls is named here.
const uses = {
  "apps/server/src/orchestration-v2/ProjectionStore.ts": ["readonly getThreadRecords: ", "readonly getRuntimeRequest: (", "readonly getNextTurnItemOrdinal: (", "orchestration_v2_projection_provider_threads"],
  "apps/server/src/orchestration-v2/EventSink.ts": ["export class EventSinkV2 ", "readonly guardPendingRequestCancellations?: boolean;"],
  "apps/server/src/orchestration-v2/ThreadManagementService.ts": ["export const ACTIVE_RUN_STATUSES = ", "export function isActiveRun(", "export function latestActiveRun("],
  "apps/server/src/serverActivation.ts": ["export const forkParked = ", "export const withoutParentSpan = "],
  "packages/provider-core/src/server/IdAllocator.ts": ["export class IdAllocatorV2 ", "readonly approvalNode: (", "readonly approvalTurnItem: ("],
};
export const files = [serverFile, requestsFile, openCodeFile, ...Object.keys(uses)];
export const approvalsFile = "apps/server/src/orchestration-v2/containerApprovals.ts";
export const creates = [approvalsFile];
export const assets = [new URL("./container-approvals.ts", import.meta.url)];
export const approvalsSource = readFileSync(assets[0], "utf8");

const stale = (file) => new Error(`The container-approvals patch no longer matches ${file}. Review the upstream source before publishing this runtime.`);

export function patchContainerApprovals(source) {
  if (Object.hasOwn(source, approvalsFile)) throw new Error("The container-approvals module already exists. Review the upstream source before publishing this runtime.");
  for (const [file, needed] of Object.entries(uses)) {
    if (typeof source[file] !== "string" || needed.some((text) => !source[file].includes(text))) throw stale(file);
  }
  const next = { ...source, [approvalsFile]: approvalsSource };
  const change = (file, before, after) => {
    if (typeof next[file] !== "string" || next[file].split(before).length !== 2) throw stale(file);
    next[file] = next[file].replace(before, () => after);
  };
  for (const name of ["ProjectionStoreV2", "IdAllocator"]) {
    if (!new RegExp(`^import \\* as ${name} from `, "m").test(next[serverFile] ?? "")) throw stale(serverFile);
  }
  const runtimeLayer = "import * as RuntimeLayer from ";
  change(serverFile, runtimeLayer, `import * as ContainerApprovals from "./orchestration-v2/containerApprovals.ts";\n${runtimeLayer}`);
  const neighbor = "  ProviderUsageLimitsIngestion.layer,\n";
  change(serverFile, neighbor, `  ContainerApprovals.layer.pipe(
    Layer.provide(
      Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
    ),
  ),
${neighbor}`);
  // The answer is already stored. Handing it to the agent's session would fail, since it never asked.
  const delivery = "          const session = yield* sessions.get(input.providerSessionId);\n";
  change(requestsFile, delivery, `          if (isContainerApproval(input.requestId)) return;\n${delivery}`);
  const projectionImport = 'import * as ProjectionStore from "./ProjectionStore.ts";\n';
  change(requestsFile, projectionImport, `import { isContainerApproval } from "./containerApprovals.ts";\n${projectionImport}`);
  // Each thread has its own OpenCode 1 server, yet unlike every other agent's its shells
  // aren't told which. OpenCode 2 shares one, and names its session in each shell.
  const environment = `        const environment = {
          ...options.environment,
          ...ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy),
`;
  change(openCodeFile, environment, `${environment}          T3CODE_THREAD_ID: input.threadId,\n`);
  return next;
}
