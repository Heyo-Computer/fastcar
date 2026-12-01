import {
  query as sdkQuery,
  type Options,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { StreamEvent, UsageSummary } from "@fastcar/shared";
import { CLAUDE_CODE_PLAN_APPEND, claudeCodeMaxcodingAppend } from "./prompts.js";

/**
 * The maxcoding worker on Claude Code, via the Claude Agent SDK.
 *
 * Claude Code brings its own harness: file read/edit/write, Bash, search, web
 * tools, context management and subagents. fastcar keeps what makes a
 * maxcoding run a maxcoding run: the engineering contract in the appended
 * system prompt, the read-only tool set for planning, the event stream the UI
 * renders, and the one verification follow-up when a run changed something
 * but reported no verification.
 *
 * Auth is ANTHROPIC_API_KEY, inherited from the server's environment by the
 * Claude Code subprocess. The VM is the sandbox, so implementing runs bypass
 * Claude Code's permission prompts: there is no one to answer them.
 */

/** The SDK's query(), injectable so tests can drive a scripted stream. */
export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

export interface ClaudeCodeRunRequest {
  task: string;
  mode: "implement" | "plan";
  cwd: string;
  reposDir: string;
  model: string;
  signal?: AbortSignal;
  onEvent: (ev: StreamEvent) => void;
  /** Hard spend ceiling for this run, in USD (CLAUDE_CODE_MAX_BUDGET_USD). */
  maxBudgetUsd?: number;
}

export interface ClaudeCodeTurn {
  text: string;
  sessionId?: string;
  usage: UsageSummary;
  /** Claude Code tool names called during the turn (Bash, Edit, Write, …). */
  toolsUsed: Set<string>;
  isError: boolean;
  errorMessage?: string;
}

/** Tools whose use means the run may have changed something on the VM. */
export const CLAUDE_CODE_CHANGE_TOOLS = ["Bash", "Edit", "MultiEdit", "Write", "NotebookEdit"];

/** Read-only built-ins for a planning run: no Bash, no edits. */
const PLAN_TOOLS = ["Read", "Grep", "Glob", "WebSearch", "WebFetch"];

export function claudeCodeOptions(
  req: ClaudeCodeRunRequest,
  abortController: AbortController,
  resume?: string,
): Options {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_AGENT_SDK_CLIENT_APP: "fastcar",
  };
  // No GitHub API token: Claude Code pushes branches with git's own
  // credentials, while opening and merging PRs stays with the delegating
  // agent's gh_* tools, where the merge-on-green-CI gate is enforced in code.
  // Bash would otherwise let it run `gh pr merge` around that gate.
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  // Claude Code refuses to skip permission prompts as root unless told it is
  // in a sandbox. The fastcar VM is one: a disposable Firecracker microVM.
  if (process.getuid?.() === 0) env.IS_SANDBOX = "1";

  const base: Options = {
    cwd: req.cwd,
    model: req.model,
    abortController,
    env,
    // Repos' own CLAUDE.md and .claude/settings.json apply, as they would for
    // a developer; the VM user's ~/.claude does not leak in.
    settingSources: ["project"],
    ...(req.maxBudgetUsd ? { maxBudgetUsd: req.maxBudgetUsd } : {}),
    ...(resume ? { resume } : {}),
  };

  if (req.mode === "plan") {
    return {
      ...base,
      tools: PLAN_TOOLS,
      allowedTools: PLAN_TOOLS,
      permissionMode: "dontAsk",
      effort: "medium",
      systemPrompt: { type: "preset", preset: "claude_code", append: CLAUDE_CODE_PLAN_APPEND },
    };
  }
  return {
    ...base,
    tools: { type: "preset", preset: "claude_code" },
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    effort: "high",
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: claudeCodeMaxcodingAppend(req.reposDir),
    },
  };
}

type Block = { type: string; [k: string]: unknown };

function blocksOf(message: unknown): Block[] {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : b.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * Translate one SDK message into the UI's stream events. Exported for tests.
 * Assistant messages become message_start/message_end plus a tool_start per
 * tool_use block; tool_result blocks in the user messages that answer them
 * become tool_end.
 */
export function translateClaudeCodeMessage(msg: SDKMessage): StreamEvent[] {
  if (msg.type === "assistant") {
    const blocks = blocksOf(msg.message);
    const text = blocks
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
    const thinking = blocks
      .filter((b) => b.type === "thinking" && typeof b.thinking === "string")
      .map((b) => b.thinking as string)
      .join("");
    const out: StreamEvent[] = [];
    if (text || thinking) {
      out.push({ kind: "message_start", role: "assistant" });
      out.push({ kind: "message_end", text, thinking: thinking || undefined });
    }
    for (const b of blocks) {
      if (b.type === "tool_use") {
        out.push({ kind: "tool_start", toolCallId: String(b.id), name: String(b.name), args: b.input });
      }
    }
    return out;
  }
  if (msg.type === "user") {
    return blocksOf(msg.message)
      .filter((b) => b.type === "tool_result")
      .map((b) => ({
        kind: "tool_end" as const,
        toolCallId: String(b.tool_use_id),
        ok: !b.is_error,
        result: toolResultText(b.content),
      }));
  }
  return [];
}

function usageFromResult(msg: Extract<SDKMessage, { type: "result" }>, model: string): UsageSummary {
  const perModel = Object.values(msg.modelUsage ?? {});
  const sum = (f: (u: (typeof perModel)[number]) => number) =>
    perModel.length ? perModel.reduce((n, u) => n + (f(u) ?? 0), 0) : undefined;
  return {
    model,
    inputTokens:
      sum((u) => u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens) ??
      msg.usage?.input_tokens,
    outputTokens: sum((u) => u.outputTokens) ?? msg.usage?.output_tokens,
    cost: msg.total_cost_usd,
  };
}

/** Run one Claude Code query (a fresh task, or a follow-up via resume). */
export async function runClaudeCodeTurn(
  req: ClaudeCodeRunRequest,
  prompt: string,
  opts: { resume?: string; queryFn?: QueryFn } = {},
): Promise<ClaudeCodeTurn> {
  const queryFn = opts.queryFn ?? (sdkQuery as QueryFn);
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  req.signal?.addEventListener("abort", onAbort);
  if (req.signal?.aborted) abortController.abort();

  const turn: ClaudeCodeTurn = { text: "", usage: { model: req.model }, toolsUsed: new Set(), isError: false };
  let lastAssistantText = "";
  try {
    for await (const msg of queryFn({ prompt, options: claudeCodeOptions(req, abortController, opts.resume) })) {
      if ("session_id" in msg && typeof msg.session_id === "string") turn.sessionId = msg.session_id;
      for (const ev of translateClaudeCodeMessage(msg)) {
        if (ev.kind === "tool_start") turn.toolsUsed.add(ev.name);
        if (ev.kind === "message_end" && ev.text) lastAssistantText = ev.text;
        req.onEvent(ev);
      }
      if (msg.type === "result") {
        turn.usage = usageFromResult(msg, req.model);
        if (msg.subtype === "success" && !msg.is_error) {
          turn.text = msg.result || lastAssistantText;
        } else {
          turn.isError = true;
          turn.errorMessage =
            msg.subtype === "success" ? msg.result || "Claude Code reported an error" : msg.subtype;
          turn.text = lastAssistantText;
        }
      }
    }
  } finally {
    req.signal?.removeEventListener("abort", onAbort);
  }
  if (req.signal?.aborted) throw new Error("subagent aborted");
  if (!turn.text) turn.text = lastAssistantText;
  return turn;
}
