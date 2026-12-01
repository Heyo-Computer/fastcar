import { useState } from "react";
import type { AgentDef } from "@fastcar/shared";
import { useStore } from "../state/store.ts";
import { navigate } from "../lib/router.ts";

/** The 409 body DELETE /api/agents/:id returns while the agent still owns work. */
interface InUse {
  error: string;
  canArchive?: boolean;
  canCascade?: boolean;
  threads?: number;
  schedules?: number;
}

/**
 * Delete button plus its inline confirmation, in the RepoPanel style: no
 * window.confirm, a red panel that says what will happen. A plain delete is
 * tried first; when the server refuses because the agent still owns threads,
 * the panel offers "Archive instead" or deleting the agent together with its
 * threads and schedules.
 *
 * The builtin conductor can never be deleted, so nothing renders for it.
 */
export function DeleteAgentControl({ agent }: { agent: AgentDef }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [inUse, setInUse] = useState<InUse | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (agent.isBuiltin) return null;

  const reset = () => {
    setOpen(false);
    setInUse(null);
    setError(null);
  };

  const finish = async () => {
    const s = useStore.getState();
    // The server broadcasts agents_updated / schedules_updated / thread_deleted;
    // reload anyway in case the socket is down.
    await Promise.all([s.loadAgents(), s.loadSchedules()]);
    reset();
  };

  const run = async (query: "" | "?cascade=1" | "?archive=1") => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}${query}`, {
        method: "DELETE",
      });
      if (res.ok) {
        if (query !== "?archive=1") navigate({ name: "agents" });
        await finish();
        return;
      }
      const body = (await res.json().catch(() => ({}))) as InUse;
      if (res.status === 403) setError("Deleting agents is admin-only.");
      else if (res.status === 409 && body.canCascade) setInUse(body);
      else setError(body.error ?? `delete failed (${res.status})`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const owned = inUse
    ? [
        inUse.threads ? `${inUse.threads} thread${inUse.threads === 1 ? "" : "s"}` : null,
        inUse.schedules ? `${inUse.schedules} schedule${inUse.schedules === 1 ? "" : "s"}` : null,
      ]
        .filter(Boolean)
        .join(" and ")
    : "";

  const btn = "rounded border px-2 py-0.5 disabled:opacity-40";

  return (
    <div className="relative">
      <button
        onClick={() => (open ? reset() : setOpen(true))}
        className="rounded-lg border border-danger/40 px-3 py-1.5 text-sm text-danger hover:bg-danger/10"
      >
        Delete
      </button>
      {open && (
        <div className="absolute right-0 z-20 mt-2 w-80 rounded-lg border border-danger/30 bg-panel px-3 py-2.5 text-[0.75rem] shadow-lg">
          {inUse ? (
            <p className="text-warn">
              <span className="text-ink">{agent.name}</span> still owns {owned}. Archive it to keep
              its history, or delete it together with everything it owns. That cannot be undone.
            </p>
          ) : (
            <p className="text-ink-dim">
              Delete <span className="text-ink">{agent.name}</span>? This cannot be undone.
            </p>
          )}
          {error && <p className="mt-1 text-danger">⚠ {error}</p>}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {inUse ? (
              <>
                {inUse.canArchive && !agent.archived && (
                  <button
                    onClick={() => void run("?archive=1")}
                    disabled={busy}
                    className={`${btn} border-border text-ink hover:bg-panel-2`}
                  >
                    Archive instead
                  </button>
                )}
                <button
                  onClick={() => void run("?cascade=1")}
                  disabled={busy}
                  className={`${btn} border-danger/50 bg-danger/10 text-danger hover:bg-danger/20`}
                >
                  {busy ? "Deleting…" : `Delete agent and ${owned}`}
                </button>
              </>
            ) : (
              <button
                onClick={() => void run("")}
                disabled={busy}
                className={`${btn} border-danger/50 bg-danger/10 text-danger hover:bg-danger/20`}
              >
                {busy ? "Deleting…" : "Delete"}
              </button>
            )}
            <button onClick={reset} className={`${btn} border-border text-ink-dim hover:bg-panel-2`}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
