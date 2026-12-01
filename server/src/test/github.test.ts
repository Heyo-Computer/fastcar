/**
 * The gh wrapper behind the gh_* tools, against a scripted gh. What matters
 * most: gh_pr_merge's green-CI gate is enforced in code, not left to a
 * prompt, and the shipper's labels get created when a repo lacks them.
 */
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { migrate } from "../db/migrate.js";
import { closePool, getPool } from "../db/pool.js";
import { registerRepo } from "../db/repos.js";
import { GhError, GitHub, MergeRefusedError, verdictOf, type GhRunner } from "../services/github.js";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://fastcar:fastcar@127.0.0.1:5433/fastcar";
const REPO = `gh-test-${Date.now().toString(36)}`;

type Reply = string | GhError;

/** A gh that answers by matching the leading args, recording every call. */
function fakeGh(routes: Array<[string, Reply | ((args: string[]) => Reply)]>) {
  const calls: string[][] = [];
  const run: GhRunner = async (args) => {
    calls.push(args);
    const line = args.join(" ");
    const hit = routes.find(([prefix]) => line.startsWith(prefix));
    if (!hit) throw new Error(`unexpected gh call: ${line}`);
    const reply = typeof hit[1] === "function" ? hit[1](args) : hit[1];
    if (reply instanceof GhError) throw reply;
    return reply;
  };
  return { run, calls };
}

const openPr = JSON.stringify({
  number: 7,
  title: "Fix it",
  state: "OPEN",
  url: "https://github.com/o/r/pull/7",
  headRefName: "agent/issue-3-fix",
  baseRefName: "main",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  isDraft: false,
});
const checks = (...buckets: string[]) =>
  JSON.stringify(buckets.map((bucket, i) => ({ name: `ci-${i}`, bucket, state: bucket.toUpperCase() })));

test("github", async (t) => {
  process.env.DATABASE_URL = DATABASE_URL;
  await migrate();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fastcar-gh-"));
  await registerRepo(REPO, "https://github.com/o/r.git", dir, "main");
  t.after(async () => {
    await getPool().query("DELETE FROM repos WHERE name = $1", [REPO]);
    fs.rmSync(dir, { recursive: true, force: true });
    await closePool();
  });

  await t.test("verdicts: green needs at least one real pass", () => {
    const c = (...b: string[]) => b.map((bucket) => ({ name: "x", bucket, state: "" }));
    assert.equal(verdictOf([]), "none");
    assert.equal(verdictOf(c("pass", "skipping")), "passed");
    assert.equal(verdictOf(c("skipping")), "none");
    assert.equal(verdictOf(c("pass", "pending")), "pending");
    assert.equal(verdictOf(c("pass", "fail")), "failed");
    assert.equal(verdictOf(c("pass", "cancel")), "failed");
  });

  await t.test("merges a green PR with squash and branch deletion", async () => {
    const gh = fakeGh([
      ["pr view 7", openPr],
      ["pr checks 7", checks("pass", "skipping")],
      ["pr merge 7", ""],
    ]);
    const out = await new GitHub(gh.run).mergePr(REPO, 7);
    assert.match(out, /Merged #7/);
    assert.deepEqual(gh.calls.at(-1), ["pr", "merge", "7", "--squash", "--delete-branch"]);
  });

  await t.test("refuses to merge unless CI ran and passed", async () => {
    for (const [body, reason] of [
      [checks("pass", "fail"), /CI failed: ci-1/],
      [checks("pending"), /still running/],
      ["[]", /no CI checks ran/],
    ] as const) {
      const gh = fakeGh([
        ["pr view 7", openPr],
        ["pr checks 7", body],
      ]);
      await assert.rejects(
        () => new GitHub(gh.run).mergePr(REPO, 7),
        (e: Error) => e instanceof MergeRefusedError && reason.test(e.message),
      );
      assert.ok(!gh.calls.some((c) => c[1] === "merge"), "never called gh pr merge");
    }
  });

  await t.test("refuses drafts, conflicts and closed PRs", async () => {
    const pr = { ...JSON.parse(openPr), isDraft: true, mergeable: "CONFLICTING", state: "CLOSED" };
    const gh = fakeGh([
      ["pr view 7", JSON.stringify(pr)],
      ["pr checks 7", checks("pass")],
    ]);
    await assert.rejects(
      () => new GitHub(gh.run).mergePr(REPO, 7),
      (e: Error) => /closed/.test(e.message) && /draft/.test(e.message) && /conflicts/.test(e.message),
    );
  });

  await t.test("reads checks from gh's non-zero exit while pending or failing", async () => {
    const gh = fakeGh([["pr checks 7", new GhError("gh pr checks failed", 8, checks("pass", "pending"))]]);
    const s = await new GitHub(gh.run).checks(REPO, 7);
    assert.equal(s.verdict, "pending");
    const none = fakeGh([["pr checks 7", new GhError("no checks reported on the 'x' branch", 1, "")]]);
    assert.equal((await new GitHub(none.run).checks(REPO, 7)).verdict, "none");
  });

  await t.test("waits for CI to settle", async () => {
    let n = 0;
    const gh = fakeGh([["pr checks 7", () => (++n < 3 ? checks("pending") : checks("pass"))]]);
    const s = await new GitHub(gh.run).waitForChecks(REPO, 7, 60, undefined, 1);
    assert.equal(s.verdict, "passed");
    assert.equal(n, 3);
  });

  await t.test("creates missing labels before labelling an issue", async () => {
    const gh = fakeGh([
      ["label list", JSON.stringify([{ name: "agent-ready" }])],
      ["label create", ""],
      ["issue edit 3", ""],
      ["issue comment 3", ""],
    ]);
    await new GitHub(gh.run).editIssue(REPO, 3, {
      addLabels: ["agent-working"],
      removeLabels: ["agent-ready"],
      comment: "Picked up.",
    });
    const created = gh.calls.filter((c) => c[0] === "label" && c[1] === "create").map((c) => c[2]);
    assert.deepEqual(created, ["agent-working"]);
    assert.ok(gh.calls.some((c) => c.join(" ") === "issue edit 3 --add-label agent-working --remove-label agent-ready"));
  });

  await t.test("lists issues oldest first", async () => {
    const gh = fakeGh([
      [
        "issue list",
        JSON.stringify([
          { number: 2, title: "b", body: "", url: "u2", labels: [{ name: "agent-ready" }], createdAt: "2026-11-02T00:00:00Z" },
          { number: 1, title: "a", body: "", url: "u1", labels: [], createdAt: "2026-11-01T00:00:00Z" },
        ]),
      ],
    ]);
    const issues = await new GitHub(gh.run).listIssues(REPO, { label: "agent-ready" });
    assert.deepEqual(issues.map((i) => i.number), [1, 2]);
    assert.deepEqual(issues[1]!.labels, ["agent-ready"]);
    assert.ok(gh.calls[0]!.includes("--label"));
  });
});
