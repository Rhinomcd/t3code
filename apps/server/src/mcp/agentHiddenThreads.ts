import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

type HiddenThreadReader = Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "listAgentHiddenThreads"
>;

const NONE: ReadonlySet<ThreadId> = new Set();

/**
 * The threads this caller may not find or open because the user hid them from agents. A hidden
 * thread and its subagents still reach each other, and a parent still reaches its own subagent.
 */
export const threadsHiddenFrom = Effect.fn("mcp.threadsHiddenFrom")(function* (
  threads: HiddenThreadReader,
  callerId: ThreadId | undefined,
) {
  const hidden = yield* threads.listAgentHiddenThreads().pipe(
    Effect.tapError((cause) => Effect.logWarning("Failed to read agent-hidden threads", cause)),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Could not check which threads the user hid from agents.",
        }),
    ),
  );
  if (hidden.length === 0) return NONE;
  const callerFamily = new Set(
    hidden.filter((thread) => thread.threadId === callerId).map((thread) => thread.hiddenBy),
  );
  return new Set(
    hidden
      .filter((thread) => !callerFamily.has(thread.hiddenBy) && thread.subagentOf !== callerId)
      .map((thread) => thread.threadId),
  );
});

export const assertNotHiddenFrom = Effect.fn("mcp.assertNotHiddenFrom")(function* (
  threads: HiddenThreadReader,
  callerId: ThreadId | undefined,
  threadId: ThreadId,
) {
  if (threadId === callerId) return;
  if (!(yield* threadsHiddenFrom(threads, callerId)).has(threadId)) return;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `The user hid thread ${threadId} from agents. Do not look for its contents elsewhere. If the user asked you to use it, tell them to right-click it and choose Show to agents.`,
  });
});
