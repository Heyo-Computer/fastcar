/**
 * Frozen snapshots of the tool wiring as it was before tools/registry.ts
 * existed.
 *
 * The registry replaced two hand-written literal arrays (the conductor's
 * allowlist, the three subagent presets) and a hand-assembled mutating set.
 * Those lists decide what every agent in the system can do, and a quietly
 * dropped or added name would not fail any other test — the mock LLM does not
 * care which tools it was offered. So the literals below are copied from the
 * pre-refactor source and must not be "fixed" to match the code: if one fails,
 * the registry changed behaviour.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildToolset,
  CHANGE_EVIDENCE_TOOLS,
  CONDUCTOR_DEFAULT_TOOLS,
  CONDITIONAL_PLAN_TOOLS,
  listTools,
  MUTATING_TOOL_NAMES,
  SUBAGENT_PRESETS,
  TOOLS,
  type ToolContext,
} from "../tools/registry.js";
import type { Config } from "../config.js";

// --- frozen: conductor.ts:123-132, with every dependency wired in ----------
const CONDUCTOR_ALLOWLIST = [
  "read", "bash", "edit", "write", "grep", "find", "ls",
  "run_subagent", "ask_user", "submit_plan",
  "memory_save", "memory_search", "memory_list", "memory_delete",
  "web_search", "browser_check", "email",
  "git_clone", "git_pull", "git_checkout", "git_commit", "git_push",
  "git_status", "git_purge", "git_list_repos",
  "heyctl",
  "create_artifact", "update_artifact", "list_artifacts",
  "mcp_install", "mcp_remove", "mcp_list_servers", "mcp_list_tools", "mcp_call",
];

// --- frozen: conductor.ts:43-52 --------------------------------------------
const MUTATING = [
  "bash", "create_artifact", "edit", "git_checkout", "git_clone", "git_commit",
  "git_pull", "git_purge", "git_push", "heyctl", "mcp_install", "mcp_remove",
  "memory_delete", "update_artifact", "write",
];

// --- frozen: subagents.ts:83-103 -------------------------------------------
const PRESETS: Record<string, string[]> = {
  maxcoding: [
    "read", "bash", "edit", "write", "grep", "find", "ls", "web_search", "browser_check",
    "git_pull", "git_checkout", "git_commit", "git_push", "git_status", "git_list_repos",
    "heyctl", "mcp_list_servers", "mcp_list_tools", "mcp_call",
  ],
  "maxcoding:plan": [
    "read", "grep", "find", "ls", "web_search", "git_status", "git_list_repos",
    "heyctl", "mcp_list_servers", "mcp_list_tools",
  ],
  minimodel: [
    "read", "grep", "find", "ls", "web_search", "git_status", "git_list_repos",
    "mcp_list_servers", "mcp_list_tools",
  ],
};

// --- deliberate additions since the freeze ---------------------------------
// Appended to the conductor allowlist (so the frozen prefix is untouched) and,
// for the ones that mutate, to the plan-mode set. Each needs its own reason.
// signal_*: Signal messaging (2026-09-22); dropped unless SIGNAL_ACCOUNT is
// set. signal_send reaches real people, so plan mode blocks it.
// email_list/email_read: reading the IMAP inbox (2026-09-30); dropped unless
// IMAP is configured. browser_*: persistent headless browser sessions
// (2026-09-30); dropped without Chromium. browser_act submits forms and
// email_send reaches real people, so plan mode blocks both.
const ADDED_TO_CONDUCTOR = [
  "signal_threads", "signal_read", "signal_send",
  "email_list", "email_read",
  "browser_open", "browser_snapshot", "browser_act", "browser_extract",
  "browser_screenshot", "browser_tabs", "browser_close",
];
const ADDED_MUTATING = ["signal_send", "email_send", "browser_act"];
// reminder_*: follow-up reminders (2026-10-01). No dependency, so never
// dropped; they only touch fastcar's own state, so plan mode allows them.
const ADDED_NO_DEPS = ["reminder_create", "reminder_list", "reminder_cancel"];
// gh_*: GitHub issues, PRs and CI for the autonomous ship loop (2026-12-01);
// dropped unless GH_TOKEN is set. Editing issues, opening and merging PRs are
// visible to others, so plan mode blocks them; gh_pr_merge additionally
// refuses in code unless CI passed. notify_owner (2026-12-01): Signal to the
// owner only; dropped unless Signal and NOTIFY_SIGNAL_RECIPIENT are set, and
// allowed in plan mode since it cannot reach anyone else.
const ADDED_AFTER_REMINDERS = [
  "gh_issue_list", "gh_issue_edit", "gh_pr_create", "gh_pr_view", "gh_pr_checks", "gh_pr_merge",
  "notify_owner",
];
const ADDED_MUTATING_GITHUB = ["gh_issue_edit", "gh_pr_create", "gh_pr_merge"];
// Read-only GitHub for maxcoding (implementing and planning): it can see
// issues and CI, while opening and merging PRs stays with the delegating agent.
const ADDED_TO_PRESETS: Record<string, string[]> = {
  maxcoding: ["gh_issue_list", "gh_pr_view", "gh_pr_checks"],
  "maxcoding:plan": ["gh_issue_list", "gh_pr_view", "gh_pr_checks"],
  minimodel: [],
};

// --- deliberate renames since the freeze -----------------------------------
// email → email_send (2026-09-30), in place, when email learned to read.
// Migration 011 renames it in stored agent allowlists as well.
const RENAMED: Record<string, string> = { email: "email_send" };
const renamed = (names: string[]) => names.map((n) => RENAMED[n] ?? n);

const cfg = {
  dataDir: "/tmp/fastcar-test",
  workdir: "/tmp",
  notifySignalRecipient: "+15550000000",
} as unknown as Config;
// The github dependency is "a token in the environment".
process.env.GH_TOKEN = "test-token";
const stub = <T,>() => ({}) as T;

/** Every optional dependency present — the production conductor's situation. */
function fullCtx(): ToolContext {
  return {
    cfg,
    threadId: "00000000-0000-0000-0000-000000000000",
    subagents: stub(),
    onSubagentEvent: () => {},
    askBridge: { ask: async () => "" },
    planBridge: { submit: () => {} },
    email: { smtpConfigured: () => true, imapConfigured: () => true } as unknown as ToolContext["email"],
    artifacts: stub(),
    mcp: stub(),
    signal: stub(),
    browsers: { available: () => true } as unknown as ToolContext["browsers"],
  };
}

test("tool registry", async (t) => {
  await t.test("the conductor allowlist is unchanged", () => {
    const want = [...renamed(CONDUCTOR_ALLOWLIST), ...ADDED_TO_CONDUCTOR, ...ADDED_NO_DEPS, ...ADDED_AFTER_REMINDERS];
    assert.deepEqual([...CONDUCTOR_DEFAULT_TOOLS], want);
    assert.deepEqual(buildToolset(CONDUCTOR_DEFAULT_TOOLS, fullCtx()).tools, want);
  });

  await t.test("the plan-mode mutating set is unchanged", () => {
    assert.deepEqual(
      [...MUTATING_TOOL_NAMES].sort(),
      [...MUTATING, ...ADDED_MUTATING, ...ADDED_MUTATING_GITHUB].sort(),
    );
  });

  await t.test("subagent presets are unchanged", () => {
    for (const [pool, want] of Object.entries(PRESETS)) {
      const preset = [...SUBAGENT_PRESETS[pool as keyof typeof SUBAGENT_PRESETS]];
      const added = ADDED_TO_PRESETS[pool] ?? [];
      assert.deepEqual(preset.filter((n) => !added.includes(n)), want, pool);
      assert.deepEqual(preset.filter((n) => added.includes(n)).sort(), [...added].sort(), `${pool} additions`);
    }
  });

  await t.test("a missing dependency drops its tools, as the old conditionals did", () => {
    const ctx = {
      ...fullCtx(), email: undefined, artifacts: undefined, mcp: undefined, signal: undefined, browsers: undefined,
    };
    const token = process.env.GH_TOKEN;
    delete process.env.GH_TOKEN;
    const { tools, dropped } = (() => {
      try {
        return buildToolset(CONDUCTOR_DEFAULT_TOOLS, ctx);
      } finally {
        process.env.GH_TOKEN = token;
      }
    })();
    const gone = ["email_send", "create_artifact", "update_artifact", "list_artifacts",
                  "mcp_install", "mcp_remove", "mcp_list_servers", "mcp_list_tools", "mcp_call",
                  ...ADDED_TO_CONDUCTOR, ...ADDED_AFTER_REMINDERS];
    assert.deepEqual(tools, [...renamed(CONDUCTOR_ALLOWLIST).filter((n) => !gone.includes(n)), ...ADDED_NO_DEPS]);
    assert.deepEqual(dropped.sort(), [...gone].sort());
  });

  await t.test("customTools and the allowlist always agree", () => {
    // Pi fixes the tool registry at session creation and an allowlist naming
    // only builtins disables every custom tool, so a mismatch here silently
    // removes a tool the agent was granted.
    for (const allowlist of [CONDUCTOR_DEFAULT_TOOLS, ...Object.values(SUBAGENT_PRESETS)]) {
      const { tools, customTools } = buildToolset(allowlist, fullCtx());
      const named = new Set(tools);
      for (const ct of customTools) {
        assert.ok(named.has(ct.name), `${ct.name} instantiated but not in the allowlist`);
      }
      const builtins = new Set(TOOLS.filter((x) => x.builtin).map((x) => x.name));
      for (const n of tools) {
        if (builtins.has(n)) continue;
        assert.ok(customTools.some((c) => c.name === n), `${n} allowlisted but never built`);
      }
    }
  });

  await t.test("a group factory only yields the names the allowlist asked for", () => {
    // createGitTools always returns all eight; granting git_status alone must
    // not smuggle in git_push.
    const { tools, customTools } = buildToolset(["git_status"], fullCtx());
    assert.deepEqual(tools, ["git_status"]);
    assert.deepEqual(customTools.map((c) => c.name), ["git_status"]);
  });

  await t.test("unknown names are dropped rather than thrown", () => {
    const { tools, dropped } = buildToolset(["read", "not_a_tool"], fullCtx());
    assert.deepEqual(tools, ["read"]);
    assert.deepEqual(dropped, ["not_a_tool"]);
  });

  await t.test("duplicates collapse", () => {
    assert.deepEqual(buildToolset(["read", "read", "grep"], fullCtx()).tools, ["read", "grep"]);
  });

  await t.test("every conditional-plan tool has a gate in conductor.ts", () => {
    // conductor.ts fails closed on anything in this set without a branch, so
    // this is really a reminder that adding one means adding a branch.
    assert.deepEqual([...CONDITIONAL_PLAN_TOOLS].sort(), ["mcp_call", "run_subagent"]);
  });

  await t.test("change-evidence stays distinct from plan-mode mutation", () => {
    // Widening this to MUTATING_TOOL_NAMES would change when a subagent is
    // sent back for a missing ## Verification section.
    assert.deepEqual([...CHANGE_EVIDENCE_TOOLS], ["edit", "write", "bash"]);
  });

  await t.test("the catalog is well formed", () => {
    const names = TOOLS.map((x) => x.name);
    assert.equal(new Set(names).size, names.length, "duplicate tool name");
    for (const def of TOOLS) {
      assert.ok(def.label && def.description, `${def.name} needs a label and description`);
      assert.equal(def.builtin, !def.group, `${def.name}: builtins have no group, others must`);
    }
  });

  await t.test("listTools reports availability with a reason", () => {
    const rows = listTools({ email: false, emailInbox: false, browser: false, artifacts: true, mcp: true, signal: false });
    const email = rows.find((r) => r.name === "email_send")!;
    assert.equal(email.available, false);
    assert.match(email.unavailableReason!, /SMTP/);
    assert.match(rows.find((r) => r.name === "email_read")!.unavailableReason!, /IMAP/);
    assert.match(rows.find((r) => r.name === "browser_act")!.unavailableReason!, /Chromium/);
    const signal = rows.find((r) => r.name === "signal_send")!;
    assert.equal(signal.available, false);
    assert.match(signal.unavailableReason!, /SIGNAL_ACCOUNT/);
    assert.equal(rows.find((r) => r.name === "read")!.available, true);
    assert.equal(rows.find((r) => r.name === "ask_user")!.alwaysOn, true);
  });

  await t.test("email tools follow the configured state, not the service's presence", () => {
    const smtpOnly = {
      ...fullCtx(),
      email: { smtpConfigured: () => true, imapConfigured: () => false } as unknown as ToolContext["email"],
    };
    const { tools, dropped } = buildToolset(["email_send", "email_list", "email_read"], smtpOnly);
    assert.deepEqual(tools, ["email_send"]);
    assert.deepEqual(dropped, ["email_list", "email_read"]);
    const noChromium = { ...fullCtx(), browsers: { available: () => false } as unknown as ToolContext["browsers"] };
    assert.deepEqual(buildToolset(["browser_open"], noChromium).tools, []);
  });
});
