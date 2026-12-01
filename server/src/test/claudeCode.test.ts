/**
 * maxcoding on Claude Code: SDK message translation, the options each mode
 * sends, the verification follow-up via resume, and abort. The Claude Agent
 * SDK's query() is replaced by a scripted stream, so no CLI or key is needed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { StreamEvent } from "@fastcar/shared";
import type { Config } from "../config.js";
import type { FastcarModels } from "../pi/runtime.js";
import {
  claudeCodeOptions,
  runClaudeCodeTurn,
  translateClaudeCodeMessage,
  type QueryFn,
} from "../pi/claudeCodeRunner.js";
import { SubagentManager } from "../pi/subagents.js";

const SESSION = "11111111-2222-3333-4444-555555555555";

const msg = (m: unknown) => m as SDKMessage;
const init = msg({ type: "system", subtype: "init", session_id: SESSION, tools: [], cwd: "/w" });
const assistant = (content: unknown[]) =>
  msg({ type: "assistant", session_id: SESSION, parent_tool_use_id: null, message: { role: "assistant", content } });
const toolResult = (id: string, text: string, isError = false) =>
  msg({
    type: "user",
    session_id: SESSION,
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] },
  });
const result = (text: string, cost = 0.01) =>
  msg({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    session_id: SESSION,
    total_cost_usd: cost,
    usage: { input_tokens: 10, output_tokens: 5 },
    modelUsage: {
      "claude-test": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 90, cacheCreationInputTokens: 0 },
    },
    num_turns: 2,
    duration_ms: 1,
    duration_api_ms: 1,
    stop_reason: "end_turn",
    permission_denials: [],
  });

/** A query() that replays scripted streams, one per call, recording options. */
function scripted(streams: SDKMessage[][]) {
  const calls: Array<{ prompt: string; options?: Options }> = [];
  const fn: QueryFn = (params) => {
    calls.push(params);
    const stream = streams[calls.length - 1] ?? [];
    return (async function* () {
      for (const m of stream) yield m;
    })();
  };
  return { fn, calls };
}

function cfg(over: Partial<Config> = {}): Config {
  return {
    workdir: "/workspace",
    reposDir: "/workspace/repos",
    maxcodingBackend: "claude-code",
    claudeCodeModel: "claude-test",
    ...over,
  } as Config;
}

describe("claude code maxcoding", () => {
  it("translates assistant text, tool calls and tool results into stream events", () => {
    const events = [
      ...translateClaudeCodeMessage(
        assistant([
          { type: "thinking", thinking: "look first" },
          { type: "text", text: "Reading the file." },
          { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "/w/a.ts" } },
        ]),
      ),
      ...translateClaudeCodeMessage(toolResult("tu_1", "export const a = 1;")),
      ...translateClaudeCodeMessage(toolResult("tu_2", "boom", true)),
      ...translateClaudeCodeMessage(init),
    ];
    assert.deepEqual(events, [
      { kind: "message_start", role: "assistant" },
      { kind: "message_end", text: "Reading the file.", thinking: "look first" },
      { kind: "tool_start", toolCallId: "tu_1", name: "Read", args: { file_path: "/w/a.ts" } },
      { kind: "tool_end", toolCallId: "tu_1", ok: true, result: "export const a = 1;" },
      { kind: "tool_end", toolCallId: "tu_2", ok: false, result: "boom" },
    ]);
  });

  it("implement runs get every tool with prompts bypassed; plan runs are read-only", () => {
    const base = {
      task: "t",
      cwd: "/workspace",
      reposDir: "/workspace/repos",
      model: "claude-test",
      onEvent: () => {},
    };
    const impl = claudeCodeOptions({ ...base, mode: "implement" }, new AbortController());
    assert.equal(impl.permissionMode, "bypassPermissions");
    assert.equal(impl.allowDangerouslySkipPermissions, true);
    assert.deepEqual(impl.tools, { type: "preset", preset: "claude_code" });
    assert.equal(impl.model, "claude-test");
    assert.deepEqual(impl.settingSources, ["project"]);
    const implPrompt = impl.systemPrompt as { append?: string };
    assert.match(implPrompt.append ?? "", /## Verify before you report/);
    assert.match(implPrompt.append ?? "", /\/workspace\/repos/);

    const plan = claudeCodeOptions({ ...base, mode: "plan" }, new AbortController());
    assert.equal(plan.permissionMode, "dontAsk");
    assert.deepEqual(plan.tools, ["Read", "Grep", "Glob", "WebSearch", "WebFetch"]);
    assert.ok(!(plan.tools as string[]).includes("Bash"));
    assert.match((plan.systemPrompt as { append?: string }).append ?? "", /## Questions for the user/);
  });

  it("asks once for verification, resuming the same session, when a run changed code", async () => {
    const { fn, calls } = scripted([
      [
        init,
        assistant([{ type: "tool_use", id: "tu_1", name: "Edit", input: { file_path: "/w/a.ts" } }]),
        toolResult("tu_1", "ok"),
        assistant([{ type: "text", text: "Changed a.ts." }]),
        result("Changed a.ts.", 0.02),
      ],
      [init, result("## Verification\nnpm test — pass", 0.01)],
    ]);
    const events: StreamEvent[] = [];
    const mgr = new SubagentManager({} as FastcarModels, cfg(), undefined, undefined, { claudeCodeQuery: fn });
    const out = await mgr.run({
      kind: "maxcoding",
      task: "change a.ts",
      taskId: "task-1",
      signal: undefined,
      onEvent: (_k, _id, ev) => events.push(ev),
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.prompt, "Task: change a.ts");
    assert.equal(calls[1]!.options?.resume, SESSION);
    assert.match(calls[1]!.prompt, /missing the required "## Verification" section/);
    assert.match(out.report, /Changed a\.ts\.[\s\S]*## Verification/);
    assert.equal(out.usage.cost, 0.03);
    assert.equal(out.usage.inputTokens, 200);
    assert.ok(events.some((e) => e.kind === "tool_start" && e.name === "Edit"));
  });

  it("does not nag a run that verified, or a read-only one", async () => {
    const { fn, calls } = scripted([
      [
        init,
        assistant([{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "npm test" } }]),
        result("Done.\n\n## Verification\nnpm test — pass"),
      ],
    ]);
    const mgr = new SubagentManager({} as FastcarModels, cfg(), undefined, undefined, { claudeCodeQuery: fn });
    await mgr.run({ kind: "maxcoding", task: "x", taskId: "t2", signal: undefined, onEvent: () => {} });
    assert.equal(calls.length, 1);

    const plan = scripted([[init, result("## Context\n…")]]);
    const mgr2 = new SubagentManager({} as FastcarModels, cfg(), undefined, undefined, {
      claudeCodeQuery: plan.fn,
    });
    const out = await mgr2.run({
      kind: "maxcoding",
      mode: "plan",
      task: "plan it",
      taskId: "t3",
      signal: undefined,
      onEvent: () => {},
    });
    assert.equal(plan.calls.length, 1);
    assert.equal(plan.calls[0]!.options?.permissionMode, "dontAsk");
    assert.match(out.report, /## Context/);
  });

  it("an abort reaches the SDK's AbortController and fails the run", async () => {
    let seen: AbortController | undefined;
    const fn: QueryFn = ({ options }) => {
      seen = options?.abortController;
      return (async function* () {
        yield init;
        await new Promise<void>((resolve) => options?.abortController?.signal.addEventListener("abort", () => resolve()));
      })();
    };
    const ac = new AbortController();
    const run = runClaudeCodeTurn(
      { task: "t", mode: "implement", cwd: "/w", reposDir: "/w/repos", model: "m", signal: ac.signal, onEvent: () => {} },
      "Task: t",
      { queryFn: fn },
    );
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(run, /aborted/);
    assert.equal(seen?.signal.aborted, true);
  });

  it("falls back to pi when no ANTHROPIC_API_KEY is set", () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const mgr = new SubagentManager({} as FastcarModels, cfg());
      assert.equal((mgr as unknown as { maxcodingBackend(): string }).maxcodingBackend(), "pi");
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});
