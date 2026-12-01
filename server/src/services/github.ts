import { execFile } from "node:child_process";
import { resolveRepo } from "./git.js";

/**
 * GitHub through the `gh` CLI, run inside a registered repository so gh
 * resolves the GitHub repo from its remote. Auth is GH_TOKEN / GITHUB_TOKEN
 * (a fine-grained PAT), which gh reads from the environment.
 *
 * The one rule enforced here rather than in a prompt: mergePr refuses unless
 * CI ran and every check passed. An autonomous agent merges on green, never
 * on "probably fine".
 */

const EXEC_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * True when gh has a token. Deliberately env-only: a `gh auth login` left on a
 * developer machine should not silently hand agents GitHub write access.
 */
export function githubConfigured(): boolean {
  return Boolean(process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim());
}

export class GhError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stdout: string,
  ) {
    super(message);
  }
}

/** The command runner, swappable for tests. */
export type GhRunner = (args: string[], cwd: string, signal?: AbortSignal) => Promise<string>;

export const runGh: GhRunner = (args, cwd, signal) =>
  new Promise((resolve, reject) => {
    execFile(
      "gh",
      args,
      {
        cwd,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
        signal,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const code = typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null;
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return reject(new GhError("the gh CLI is not installed on this machine", null, ""));
        }
        reject(new GhError(`gh ${args.slice(0, 3).join(" ")} failed: ${(stderr || err.message).trim()}`, code, stdout));
      },
    );
  });

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  createdAt: string;
}

export interface Check {
  name: string;
  /** gh's normalised outcome: pass | fail | pending | skipping | cancel. */
  bucket: string;
  state: string;
  link?: string;
}

export interface ChecksSummary {
  checks: Check[];
  /** passed: ≥1 check and none pending/failed. none: CI reported nothing. */
  verdict: "passed" | "failed" | "pending" | "none";
}

export interface PrInfo {
  number: number;
  title: string;
  state: string;
  url: string;
  headRefName: string;
  baseRefName: string;
  mergeable: string;
  mergeStateStatus: string;
  isDraft: boolean;
}

export class GitHub {
  constructor(private readonly run: GhRunner = runGh) {}

  private async cwd(repo: string): Promise<string> {
    return (await resolveRepo(repo)).path;
  }

  async listIssues(
    repo: string,
    opts: { label?: string; state?: "open" | "closed" | "all"; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Issue[]> {
    const args = [
      "issue", "list",
      "--state", opts.state ?? "open",
      "--limit", String(Math.min(Math.max(opts.limit ?? 20, 1), 100)),
      "--json", "number,title,body,url,labels,createdAt",
    ];
    if (opts.label) args.push("--label", opts.label);
    const out = await this.run(args, await this.cwd(repo), signal);
    const rows = JSON.parse(out || "[]") as Array<Omit<Issue, "labels"> & { labels: Array<{ name: string }> }>;
    // Oldest first: the queue order an agent should work in.
    return rows
      .map((r) => ({ ...r, labels: r.labels.map((l) => l.name) }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async editIssue(
    repo: string,
    number: number,
    opts: { addLabels?: string[]; removeLabels?: string[]; comment?: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const cwd = await this.cwd(repo);
    const done: string[] = [];
    // GitHub rejects --add-label for a label the repository does not have
    // yet, and agent-working / agent-blocked usually don't exist on day one.
    // Create only the missing ones, leaving existing labels untouched.
    if (opts.addLabels?.length) {
      const existing = new Set(
        (JSON.parse((await this.run(["label", "list", "--json", "name", "--limit", "500"], cwd, signal)) || "[]") as Array<{
          name: string;
        }>).map((l) => l.name.toLowerCase()),
      );
      for (const label of opts.addLabels) {
        if (!existing.has(label.toLowerCase())) await this.run(["label", "create", label], cwd, signal);
      }
    }
    if (opts.addLabels?.length || opts.removeLabels?.length) {
      const args = ["issue", "edit", String(number)];
      if (opts.addLabels?.length) args.push("--add-label", opts.addLabels.join(","));
      if (opts.removeLabels?.length) args.push("--remove-label", opts.removeLabels.join(","));
      await this.run(args, cwd, signal);
      done.push("labels updated");
    }
    if (opts.comment?.trim()) {
      await this.run(["issue", "comment", String(number), "--body", opts.comment], cwd, signal);
      done.push("comment posted");
    }
    return done.join(", ") || "nothing to change";
  }

  /** Open a PR from the repo's current branch. Returns the PR URL. */
  async createPr(
    repo: string,
    opts: { title: string; body: string; base?: string; draft?: boolean },
    signal?: AbortSignal,
  ): Promise<string> {
    const cwd = await this.cwd(repo);
    const args = ["pr", "create", "--title", opts.title, "--body", opts.body];
    if (opts.base) args.push("--base", opts.base);
    if (opts.draft) args.push("--draft");
    return (await this.run(args, cwd, signal)).trim().split("\n").pop() ?? "";
  }

  async viewPr(repo: string, pr: string | number, signal?: AbortSignal): Promise<PrInfo> {
    const out = await this.run(
      [
        "pr", "view", String(pr),
        "--json", "number,title,state,url,headRefName,baseRefName,mergeable,mergeStateStatus,isDraft",
      ],
      await this.cwd(repo),
      signal,
    );
    return JSON.parse(out) as PrInfo;
  }

  async checks(repo: string, pr: string | number, signal?: AbortSignal): Promise<ChecksSummary> {
    let out: string;
    try {
      out = await this.run(["pr", "checks", String(pr), "--json", "name,bucket,state,link"], await this.cwd(repo), signal);
    } catch (err) {
      // gh exits non-zero while checks are pending (8) or failing (1) but
      // still prints the JSON; with no CI at all it prints a message instead.
      if (err instanceof GhError && err.stdout.trim().startsWith("[")) out = err.stdout;
      else if (err instanceof GhError && /no checks reported/i.test(err.message)) out = "[]";
      else throw err;
    }
    const checks = JSON.parse(out || "[]") as Check[];
    return { checks, verdict: verdictOf(checks) };
  }

  /**
   * Poll until CI settles or `waitSeconds` passes. Returns the last summary,
   * which may still be pending if the wait ran out.
   */
  async waitForChecks(
    repo: string,
    pr: string | number,
    waitSeconds: number,
    signal?: AbortSignal,
    pollMs = 20_000,
  ): Promise<ChecksSummary> {
    const deadline = Date.now() + waitSeconds * 1000;
    // CI often registers its checks a few seconds after the PR opens, so an
    // empty list is treated like pending until the wait runs out.
    for (;;) {
      const summary = await this.checks(repo, pr, signal);
      const settled = summary.verdict === "passed" || summary.verdict === "failed";
      if (settled || Date.now() + pollMs > deadline) return summary;
      await sleep(pollMs, signal);
    }
  }

  /** Squash-merge (by default) after re-checking CI. Throws MergeRefusedError. */
  async mergePr(
    repo: string,
    pr: string | number,
    opts: { method?: "squash" | "merge" | "rebase"; deleteBranch?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<string> {
    const info = await this.viewPr(repo, pr, signal);
    const reasons: string[] = [];
    if (info.state !== "OPEN") reasons.push(`it is ${info.state.toLowerCase()}`);
    if (info.isDraft) reasons.push("it is a draft");
    if (info.mergeable === "CONFLICTING") reasons.push("it has merge conflicts");
    const summary = await this.checks(repo, pr, signal);
    if (summary.verdict === "none") reasons.push("no CI checks ran on it");
    if (summary.verdict === "pending") reasons.push("CI checks are still running");
    if (summary.verdict === "failed") {
      const failed = summary.checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel").map((c) => c.name);
      reasons.push(`CI failed: ${failed.join(", ")}`);
    }
    if (reasons.length) throw new MergeRefusedError(info.number, reasons);

    const args = ["pr", "merge", String(info.number), `--${opts.method ?? "squash"}`];
    if (opts.deleteBranch ?? true) args.push("--delete-branch");
    await this.run(args, await this.cwd(repo), signal);
    return `Merged #${info.number} (${info.url}) into ${info.baseRefName} with ${opts.method ?? "squash"}.`;
  }
}

export class MergeRefusedError extends Error {
  constructor(
    readonly pr: number,
    readonly reasons: string[],
  ) {
    super(`Refusing to merge #${pr}: ${reasons.join("; ")}.`);
  }
}

export function verdictOf(checks: Check[]): ChecksSummary["verdict"] {
  if (checks.length === 0) return "none";
  if (checks.some((c) => c.bucket === "fail" || c.bucket === "cancel")) return "failed";
  if (checks.some((c) => c.bucket === "pending")) return "pending";
  // Every check passed or was skipped; at least one must actually have passed.
  return checks.some((c) => c.bucket === "pass") ? "passed" : "none";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
