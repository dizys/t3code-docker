// t3code-docker: t3-vault asks here before it uses a credential marked "Ask before use".
// T3 Code records the request itself, so every client shows its own approval card for every
// agent, in every access mode. An agent's client could not show one, or would answer it.
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerActivation from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ACTIVE_RUN_STATUSES, isActiveRun, latestActiveRun } from "./ThreadManagementService.ts";

const REQUEST_PREFIX = "runtime-request:container-approval:";
/** No agent waits for these answers, so nothing is sent to a provider session. */
export const isContainerApproval = (requestId: string) => requestId.startsWith(REQUEST_PREFIX);

const MAX_BODY = 64 * 1024;
const MAX_WAIT_MS = 10 * 60_000;
const MAX_OPEN = 64;
const POLL = "400 millis";
const MAX_FAILED_POLLS = 5;

interface Use {
  readonly name: string;
  readonly revision: string;
}
interface Ask {
  readonly threadId?: string;
  /** The agent's own name for the conversation a command runs in. */
  readonly session?: { readonly driver: string; readonly id: string };
  readonly uses: ReadonlyArray<Use>;
  readonly prompt: string;
  readonly reason?: string;
  /** Names everything about the command, including what the card cannot show in full. */
  readonly operation: string;
  /** Whether the same command can be recognized again, and so pick its card up again. */
  readonly repeatable: boolean;
  readonly waitMs: number;
}
type Outcome = "allowed" | "denied" | "ended";
interface Card {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run;
  readonly node: OrchestrationV2ExecutionNode;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: OrchestrationV2TurnItem;
  readonly outcome: Deferred.Deferred<Outcome>;
  waiting: boolean;
  used: boolean;
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const isOptionalText = (value: unknown, max: number) => value === undefined || isText(value, max);

function readAsk(text: string): Ask | undefined {
  let ask: Ask;
  try {
    ask = JSON.parse(text) as Ask;
  } catch {
    return undefined;
  }
  return typeof ask === "object" &&
    ask !== null &&
    isOptionalText(ask.threadId, 256) &&
    (ask.session === undefined ||
      (isText(ask.session?.driver, 64) && isText(ask.session?.id, 256))) &&
    Array.isArray(ask.uses) &&
    ask.uses.length > 0 &&
    ask.uses.length <= 64 &&
    ask.uses.every((use) => isText(use?.name, 64) && isText(use?.revision, 64)) &&
    isText(ask.prompt, 16_000) &&
    isOptionalText(ask.reason, 2_000) &&
    isText(ask.operation, 128) &&
    typeof ask.repeatable === "boolean" &&
    Number.isFinite(ask.waitMs)
    ? ask
    : undefined;
}

const useKey = (use: Use) => `${use.name}@${use.revision}`;

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const sql = yield* SqlClient.SqlClient;
  const cards = new Set<Card>();

  /** The calling thread, or the nearest one above it that is running: subagents have no run. */
  const findRun = Effect.fn("containerApprovals.findRun")(function* (ask: Ask) {
    let threadId = ask.threadId === undefined ? undefined : ThreadId.make(ask.threadId);
    // OpenCode 2 and Cursor share one process between threads, so their shells only know their
    // own session. One T3 doesn't know belongs to an agent started inside the calling thread.
    if (ask.session !== undefined) {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_provider_threads
        WHERE driver = ${ask.session.driver} AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END = ${ask.session.id}
        LIMIT 1`;
      if (rows[0] !== undefined) threadId = ThreadId.make(rows[0].thread_id);
    }
    for (let depth = 0; threadId !== undefined && depth < 8; depth += 1) {
      const records = yield* projections.getThreadRecords(threadId, ["runs", "providerThreads"], {
        runStatuses: ACTIVE_RUN_STATUSES,
      });
      const run = latestActiveRun(records);
      const providerSessionId = records.providerThreads.find(
        (entry) => entry.id === run?.providerThreadId,
      )?.providerSessionId;
      if (run !== undefined && run.rootNodeId !== null && providerSessionId) {
        return { threadId, run, rootNodeId: run.rootNodeId, providerSessionId };
      }
      const { parentThreadId, relationshipToParent } = records.thread.lineage;
      threadId =
        relationshipToParent === "subagent" && parentThreadId !== null ? parentThreadId : undefined;
    }
    return undefined;
  });

  /** "Allow in this thread" answers are kept by the thread itself, as the requests they answered. */
  const allowedInThread = Effect.fn("containerApprovals.allowedInThread")(function* (
    threadId: ThreadId,
  ) {
    const records = yield* projections.getThreadRecords(threadId, ["runtimeRequests"], {
      runtimeRequestStatuses: ["resolved"],
    });
    return new Set(
      records.runtimeRequests.flatMap((request) =>
        isContainerApproval(request.id) && request.decision === "acceptForSession"
          ? (request.nativeRequestRef?.nativeId ?? "").split(" ")
          : [],
      ),
    );
  });

  const write = Effect.fn("containerApprovals.write")(function* (
    card: Pick<Card, "threadId" | "run" | "node" | "request" | "item">,
    onlyPending: boolean,
  ) {
    const base = {
      threadId: card.threadId,
      runId: card.run.id,
      nodeId: card.node.id,
      providerInstanceId: card.run.providerInstanceId,
      occurredAt: card.item.updatedAt,
    };
    const id = () => ids.allocate.event({ threadId: card.threadId });
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      { ...base, id: yield* id(), type: "runtime-request.updated", payload: card.request },
      { ...base, id: yield* id(), type: "node.updated", payload: card.node },
      { ...base, id: yield* id(), type: "turn-item.updated", payload: card.item },
    ];
    yield* sink.write({ events, guardPendingRequestCancellations: onlyPending });
  });

  /** A card nobody can act on any more, because its turn ended first. */
  const close = Effect.fn("containerApprovals.close")(function* (card: Card) {
    const now = yield* DateTime.now;
    yield* write(
      {
        ...card,
        node: { ...card.node, status: "cancelled", completedAt: now },
        request: {
          ...card.request,
          status: "cancelled",
          responseCapability: { type: "not_resumable", reason: "The turn ended." },
          resolvedAt: now,
        },
        item: { ...card.item, status: "cancelled", completedAt: now, updatedAt: now },
      },
      true,
    );
  });

  /** Whether the turn that asked still runs. Steering can restart a run under a new root. */
  const isAsking = Effect.fn("containerApprovals.isAsking")(function* (card: Card) {
    const records = yield* projections.getThreadRecords(card.threadId, ["runs"], {
      runIds: [card.run.id],
    });
    const run = records.runs.find((entry) => entry.id === card.run.id);
    return run !== undefined && isActiveRun(run) && run.rootNodeId === card.run.rootNodeId;
  });

  /** Returns whether the card still needs following. */
  const check = Effect.fn("containerApprovals.check")(function* (card: Card) {
    const request = yield* projections.getRuntimeRequest(card.threadId, card.request.id);
    if (request?.status !== "pending" && request?.status !== "resolved") return false;
    // Before the answer counts: a yes that arrives with the end of the turn runs nothing.
    if (!(yield* isAsking(card))) {
      if (request.status === "pending") yield* close(card);
      return false;
    }
    if (request.status === "resolved") {
      const allowed = request.decision === "accept" || request.decision === "acceptForSession";
      yield* Deferred.succeed(card.outcome, allowed ? "allowed" : "denied");
    }
    return true;
  });

  const follow = Effect.fn("containerApprovals.follow")(
    function* (card: Card) {
      let failed = 0;
      while (!card.used) {
        yield* Effect.sleep(POLL);
        const more = yield* check(card).pipe(
          Effect.tap(() => Effect.sync(() => void (failed = 0))),
          Effect.catch((error) =>
            (failed += 1) < MAX_FAILED_POLLS ? Effect.succeed(true) : Effect.fail(error),
          ),
        );
        if (!more) return;
      }
    },
    (effect, card) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not follow a container approval", { cause }).pipe(
            // A card nobody follows would keep the thread waiting.
            Effect.andThen(close(card)),
            Effect.ignoreCause,
          ),
        ),
        Effect.ensuring(
          Effect.suspend(() => {
            cards.delete(card);
            return Deferred.succeed(card.outcome, "ended");
          }),
        ),
      ),
  );

  const show = Effect.fn("containerApprovals.show")(function* (
    ask: Ask,
    uses: ReadonlyArray<Use>,
    key: string,
    found: NonNullable<Effect.Success<ReturnType<typeof findRun>>>,
  ) {
    const { threadId, run, rootNodeId, providerSessionId } = found;
    const now = yield* DateTime.now;
    const requestId = RuntimeRequestId.make(`${REQUEST_PREFIX}${NodeCrypto.randomUUID()}`);
    const nodeId = ids.derive.approvalNode({ requestId });
    const shared = {
      threadId,
      runId: run.id,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      startedAt: now,
      completedAt: null,
    };
    const card: Card = {
      key,
      threadId,
      run,
      node: {
        ...shared,
        id: nodeId,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind: "approval_request",
        status: "waiting",
        countsForRun: false,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
      },
      request: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: {
          driver: ProviderDriverKind.make("container"),
          nativeId: uses.map(useKey).join(" "),
          strength: "strong",
        },
        kind: "permission",
        status: "pending",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: null,
      },
      item: {
        ...shared,
        id: ids.derive.approvalTurnItem({ requestId }),
        nodeId,
        parentItemId: null,
        ordinal: yield* projections.getNextTurnItemOrdinal(threadId),
        status: "waiting",
        title: null,
        updatedAt: now,
        type: "approval_request",
        requestId,
        requestKind: "permission",
        appName: `Vault · ${uses.map((use) => use.name).join(", ")}`,
        prompt: ask.prompt,
        ...(ask.reason === undefined ? {} : { reason: ask.reason }),
        options: [
          { decision: "decline", label: "Deny" },
          { decision: "acceptForSession", label: "Allow in this thread" },
          { decision: "accept", label: "Allow once" },
        ],
      },
      outcome: yield* Deferred.make<Outcome>(),
      waiting: false,
      used: false,
    };
    yield* write(card, false);
    return card;
  });

  const answer = Effect.fn("containerApprovals.answer")(function* (ask: Ask) {
    const found = yield* findRun(ask);
    if (found === undefined) return "unavailable";
    const allowed = yield* allowedInThread(found.threadId);
    const uses = ask.uses.filter((use) => !allowed.has(useKey(use)));
    if (uses.length === 0) return "allowed";
    const key = JSON.stringify([found.run.id, found.rootNodeId, uses.map(useKey), ask.operation]);
    // Showing a card and arranging its end happen whole, even if the command goes away meanwhile.
    // A card is never left without someone to follow it or close it.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // A command that stopped waiting picks its card up again. Two at once each get their own.
        let card = [...cards].find((entry) => entry.key === key && !entry.waiting && !entry.used);
        if (card === undefined) {
          if (cards.size >= MAX_OPEN) return "unavailable";
          card = yield* show(ask, uses, key, found);
          cards.add(card);
          yield* Effect.forkIn(
            Effect.interruptible(ServerActivation.withoutParentSpan(follow(card))),
            scope,
          );
        }
        const waited = card;
        waited.waiting = true;
        return yield* restore(
          Deferred.await(waited.outcome).pipe(
            // One answer allows one command.
            Effect.tap(() => Effect.sync(() => void (waited.used = true))),
            Effect.timeoutOrElse({
              duration: Math.min(Math.max(ask.waitMs, 0), MAX_WAIT_MS),
              orElse: () => Effect.succeed("waiting" as const),
            }),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              waited.waiting = false;
              // No later command can be matched to this card, so an answer would do nothing.
              if (ask.repeatable || waited.used) return Effect.void;
              waited.used = true;
              return close(waited).pipe(Effect.ignoreCause);
            }),
          ),
        );
      }),
    );
  });

  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();
  const server = NodeHttp.createServer((request, response) => {
    const reply = (code: number, status: string) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify({ status }));
    };
    const chunks: Array<Buffer> = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      const ask = readAsk(Buffer.concat(chunks).toString("utf8"));
      if (request.method !== "POST" || ask === undefined) return reply(400, "invalid");
      const fiber = Effect.runForkWith(context)(
        answer(ask).pipe(
          Effect.flatMap((status) => Effect.sync(() => reply(200, status))),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not ask for a container approval", { cause }).pipe(
              Effect.andThen(Effect.sync(() => reply(500, "failed"))),
            ),
          ),
        ),
      );
      response.on("close", () => void Effect.runFork(Fiber.interrupt(fiber)));
    });
  });
  return server;
});

/** Whether another server still answers there, such as the one this server is taking over from. */
const isAnswered = (socket: string) =>
  Effect.callback<boolean>((resume) => {
    const probe = NodeNet.connect(socket);
    probe.once("connect", () => {
      probe.destroy();
      resume(Effect.succeed(true));
    });
    probe.once("error", () => resume(Effect.succeed(false)));
  });

const listen = Effect.fn("containerApprovals.listen")(function* (socket: string) {
  const server = yield* make;
  while (yield* isAnswered(socket)) yield* Effect.sleep("2 seconds");
  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      NodeFs.mkdirSync(NodePath.dirname(socket), { recursive: true, mode: 0o700 });
      NodeFs.rmSync(socket, { force: true });
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(socket, () => {
        NodeFs.chmodSync(socket, 0o600);
        resume(Effect.void);
      });
    }),
    // Closing the server also removes its socket.
    () =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
});

/** Only in the container, whose launcher sets the run folder. Without it, nothing listens. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const folder = process.env.T3_RUN_DIR;
    if (!folder?.startsWith("/")) return;
    yield* ServerActivation.forkParked(
      listen(NodePath.join(folder, "approvals.sock")).pipe(
        Effect.andThen(Effect.never),
        Effect.scoped,
        // T3 Code runs without it, and t3-vault refuses protected credentials.
        Effect.catchCause((cause) =>
          Effect.logWarning("Container approvals are not available", { cause }),
        ),
      ),
    );
  }),
);
