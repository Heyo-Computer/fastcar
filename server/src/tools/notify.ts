import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { SignalService } from "../services/signal.js";

/**
 * notify_owner: a Signal message to the one person who runs this fastcar
 * (NOTIFY_SIGNAL_RECIPIENT). Unlike signal_send it cannot reach anyone else,
 * which is what makes it safe to hand an unattended agent: it reports what it
 * shipped, or why it stopped, without being able to message arbitrary people.
 */
export function createNotifyTool(signal: SignalService, recipient: string) {
  return defineTool({
    name: "notify_owner",
    label: "Notify the owner",
    description:
      "Send a short Signal message to the owner of this fastcar: what you shipped (PR link, merge, deploy result) or why you stopped. " +
      "Lead with the outcome in one line; keep it under ~600 characters. It cannot message anyone else.",
    parameters: Type.Object({
      message: Type.String({ description: "Plain-text message" }),
    }),
    execute: async (_id, p, abort) => {
      if (!p.message.trim()) throw new Error("notify_owner needs a message.");
      const res = await signal.send(recipient, { message: p.message.trim() }, abort);
      const text =
        res.delivered > 0
          ? `Notified the owner (message #${res.timestamp}).`
          : `Signal did not deliver the notification: ${res.failures.map((f) => f.type).join(", ") || "unknown reason"}.`;
      return { content: [{ type: "text", text }], details: { delivered: res.delivered } };
    },
  });
}
