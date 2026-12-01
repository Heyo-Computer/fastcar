import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { GitHub, type ChecksSummary } from "../services/github.js";

const REPO = Type.String({ description: "Name of a registered repository (see git_list_repos)" });
const PR = Type.Union([Type.Integer(), Type.String()], {
  description: "Pull request number, URL, or branch name",
});

/** Longest a single gh_pr_checks call may block; call again to keep waiting. */
const MAX_WAIT_SECONDS = 30 * 60;

function checksText(s: ChecksSummary): string {
  if (s.checks.length === 0) return "No CI checks reported on this pull request.";
  const lines = s.checks.map((c) => `- ${c.bucket.padEnd(8)} ${c.name}${c.link ? ` (${c.link})` : ""}`);
  return `CI ${s.verdict}:\n${lines.join("\n")}`;
}

export function createGithubTools(gh = new GitHub()) {
  const issueList = defineTool({
    name: "gh_issue_list",
    label: "List GitHub issues",
    description:
      "List a registered repository's GitHub issues, oldest first, optionally filtered by label (e.g. agent-ready). Returns number, title, labels, url and body.",
    parameters: Type.Object({
      repo: REPO,
      label: Type.Optional(Type.String({ description: "Only issues carrying this label" })),
      state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")])),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    }),
    execute: async (_id, p, signal) => {
      const issues = await gh.listIssues(p.repo, { label: p.label, state: p.state, limit: p.limit }, signal);
      const text = issues.length
        ? issues
            .map(
              (i) =>
                `#${i.number} ${i.title} [${i.labels.join(", ")}] ${i.url}\n${i.body.trim().slice(0, 4000) || "(no description)"}`,
            )
            .join("\n\n---\n\n")
        : "No matching issues.";
      return { content: [{ type: "text", text }], details: { count: issues.length } };
    },
  });

  const issueEdit = defineTool({
    name: "gh_issue_edit",
    label: "Update GitHub issue",
    description:
      "Add or remove labels on a GitHub issue and/or post a comment. Use it to claim an issue (agent-working) and to report progress or a blocker on it.",
    parameters: Type.Object({
      repo: REPO,
      number: Type.Integer({ description: "Issue number" }),
      add_labels: Type.Optional(Type.Array(Type.String())),
      remove_labels: Type.Optional(Type.Array(Type.String())),
      comment: Type.Optional(Type.String({ description: "Markdown comment to post" })),
    }),
    execute: async (_id, p, signal) => {
      const out = await gh.editIssue(
        p.repo,
        p.number,
        { addLabels: p.add_labels, removeLabels: p.remove_labels, comment: p.comment },
        signal,
      );
      return { content: [{ type: "text", text: `#${p.number}: ${out}` }], details: {} };
    },
  });

  const prCreate = defineTool({
    name: "gh_pr_create",
    label: "Open pull request",
    description:
      "Open a pull request from the repository's current branch, which must already be pushed (git_push). Put 'Closes #<issue>' in the body to link an issue. Returns the PR URL.",
    parameters: Type.Object({
      repo: REPO,
      title: Type.String(),
      body: Type.String({ description: "Markdown description: what changed, why, and how it was verified" }),
      base: Type.Optional(Type.String({ description: "Target branch; defaults to the repo's default branch" })),
      draft: Type.Optional(Type.Boolean()),
    }),
    execute: async (_id, p, signal) => {
      const url = await gh.createPr(p.repo, { title: p.title, body: p.body, base: p.base, draft: p.draft }, signal);
      return { content: [{ type: "text", text: `Opened ${url}` }], details: { url } };
    },
  });

  const prView = defineTool({
    name: "gh_pr_view",
    label: "View pull request",
    description: "Show a pull request's state, branches, draft flag and mergeability.",
    parameters: Type.Object({ repo: REPO, pr: PR }),
    execute: async (_id, p, signal) => {
      const info = await gh.viewPr(p.repo, p.pr, signal);
      const text =
        `#${info.number} ${info.title}\n${info.url}\nstate: ${info.state}${info.isDraft ? " (draft)" : ""}\n` +
        `${info.headRefName} → ${info.baseRefName}\nmergeable: ${info.mergeable} (${info.mergeStateStatus})`;
      return { content: [{ type: "text", text }], details: info };
    },
  });

  const prChecks = defineTool({
    name: "gh_pr_checks",
    label: "PR CI checks",
    description:
      `Report a pull request's CI checks. With wait_seconds (max ${MAX_WAIT_SECONDS}), block until CI passes or fails, or the wait runs out — call again to keep waiting.`,
    parameters: Type.Object({
      repo: REPO,
      pr: PR,
      wait_seconds: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_SECONDS })),
    }),
    execute: async (_id, p, signal) => {
      const wait = Math.min(p.wait_seconds ?? 0, MAX_WAIT_SECONDS);
      const summary = wait > 0 ? await gh.waitForChecks(p.repo, p.pr, wait, signal) : await gh.checks(p.repo, p.pr, signal);
      return { content: [{ type: "text", text: checksText(summary) }], details: { verdict: summary.verdict } };
    },
  });

  const prMerge = defineTool({
    name: "gh_pr_merge",
    label: "Merge pull request",
    description:
      "Merge a pull request (squash by default, deleting its branch). Refuses unless CI ran and every check passed, the PR is open, not a draft and has no conflicts — wait with gh_pr_checks first.",
    parameters: Type.Object({
      repo: REPO,
      pr: PR,
      method: Type.Optional(Type.Union([Type.Literal("squash"), Type.Literal("merge"), Type.Literal("rebase")])),
      delete_branch: Type.Optional(Type.Boolean()),
    }),
    execute: async (_id, p, signal) => {
      const text = await gh.mergePr(p.repo, p.pr, { method: p.method, deleteBranch: p.delete_branch }, signal);
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  return [issueList, issueEdit, prCreate, prView, prChecks, prMerge];
}
