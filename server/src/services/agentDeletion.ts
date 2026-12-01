import * as agentsDb from "../db/agents.js";
import * as threadsDb from "../db/threads.js";
import { AgentValidationError, type AgentService } from "./agents.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What still belongs to an agent, reported when a plain delete is refused. */
export interface AgentDependents {
  threads: number;
  schedules: number;
}

/** No agent has that id. */
export class AgentNotFoundError extends AgentValidationError {}

/** A plain delete was refused because the agent still owns threads. */
export class AgentInUseError extends AgentValidationError {
  constructor(
    message: string,
    readonly dependents: AgentDependents,
  ) {
    super(message);
  }
}

export interface AgentDeletionDeps {
  agents: AgentService;
  /**
   * Thread teardown. ThreadManager.deleteThread aborts a live run and removes
   * the Pi session file, browser sessions and trigger tokens, not just the row.
   */
  manager?: { deleteThread(threadId: string): Promise<void> };
  /** Schedule teardown; scheduler.remove also drops the schedule's webhook token. */
  scheduler?: { list(agentId?: string): Promise<Array<{ id: string }>>; remove(id: string): Promise<void> };
}

/**
 * Delete a user-created agent.
 *
 * Without `cascade` the delete is refused while the agent owns threads (an
 * AgentInUseError carrying the counts, which the UI turns into "Archive
 * instead, or delete everything?"). With `cascade` its threads and schedules
 * go first, each through its owning service so nothing is left behind on
 * disk or in the token store. Schedules are always removed through the
 * scheduler, even without cascade: the FK would drop the rows anyway, but
 * not their webhook tokens.
 */
export async function deleteAgent(
  deps: AgentDeletionDeps,
  id: string,
  opts: { cascade?: boolean } = {},
): Promise<void> {
  // A malformed id would reach Postgres as an invalid uuid and surface as a 500.
  const rec = UUID_RE.test(id) ? await deps.agents.get(id) : null;
  if (!rec) throw new AgentNotFoundError(`no such agent: ${id}`);
  if (rec.isBuiltin) throw new AgentValidationError("the builtin agent cannot be deleted");

  const threadIds = await agentsDb.listThreadIdsForAgent(id);
  const schedules = (await deps.scheduler?.list(id)) ?? [];

  if (!opts.cascade && threadIds.length > 0) {
    throw new AgentInUseError(
      `"${rec.name}" still owns ${threadIds.length} thread(s)` +
        (schedules.length ? ` and ${schedules.length} schedule(s)` : "") +
        ". Archive it instead, or delete it together with everything it owns.",
      { threads: threadIds.length, schedules: schedules.length },
    );
  }

  // Schedules first, so none fires a new run while its agent's threads go.
  for (const s of schedules) await deps.scheduler!.remove(s.id);
  for (const threadId of threadIds) {
    if (deps.manager) await deps.manager.deleteThread(threadId);
    else await threadsDb.deleteThread(threadId);
  }
  await deps.agents.delete(id);
}
