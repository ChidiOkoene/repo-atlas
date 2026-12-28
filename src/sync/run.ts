import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { isGitWorkTree, isDirtyWorkTree, readOriginUrl, runGit, gitStdout } from "./git.js";
import { localPathFromUrl } from "./config.js";
import { assertExistingRepoDestSafe, assertRepoDestInsideWorkspace, destEntryExists } from "./paths.js";
import { redactSecrets, redactUrl } from "./redact.js";
import type { RepoAtlasRepoConfig, SyncAction, SyncRepoPlan, SyncRepoResult } from "./types.js";

export async function planRepoSync(workspace: string, repo: RepoAtlasRepoConfig): Promise<SyncRepoPlan> {
  const dest = path.resolve(workspace, repo.name);
  assertRepoDestInsideWorkspace(workspace, dest, repo.name);
  await assertExistingRepoDestSafe(workspace, dest, repo.name);
  const action: SyncAction = (await destEntryExists(dest)) ? "update" : "clone";
  const plan: SyncRepoPlan = {
    name: repo.name,
    url: repo.url,
    dest,
    action,
    depth: repo.depth,
  };
  if (repo.ref) {
    plan.ref = repo.ref;
  }
  return plan;
}

export async function inspectRepoPlan(plan: SyncRepoPlan, dryRun = false): Promise<string | undefined> {
  try {
    await assertExistingRepoDestSafe(path.dirname(plan.dest), plan.dest, plan.name);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (plan.action === "clone") {
    return undefined;
  }
  return validateExistingCheckout(plan, dryRun);
}

export async function syncRepo(plan: SyncRepoPlan, dryRun: boolean): Promise<SyncRepoResult> {
  const result: SyncRepoResult = {
    name: plan.name,
    url: redactUrl(plan.url),
    dest: plan.dest,
    action: plan.action,
    status: dryRun ? "planned" : "ok",
    depth: plan.depth,
  };
  if (plan.ref) {
    result.ref = plan.ref;
  }

  try {
    const problem = await inspectRepoPlan(plan, dryRun);
    if (problem) {
      throw new Error(problem);
    }
    if (dryRun) {
      return result;
    }
    if (plan.action === "clone") {
      await cloneRepo(plan);
    } else {
      await updateRepo(plan);
    }
    return result;
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      ...result,
      status: "error",
      error: message,
    };
  }
}

async function cloneRepo(plan: SyncRepoPlan): Promise<void> {
  const createdHere = !(await destEntryExists(plan.dest));
  await mkdir(path.dirname(plan.dest), { recursive: true });
  try {
    const args = ["clone"];
    if (plan.depth > 0) {
      args.push("--depth", String(plan.depth));
    }
    if (plan.ref && !looksLikeCommitSha(plan.ref)) {
      args.push("--branch", plan.ref);
    }
    args.push("--", plan.url, plan.dest);
    await runGit(args);

    if (plan.ref && looksLikeCommitSha(plan.ref)) {
      await checkoutRef(plan.dest, plan.ref, plan.depth);
    }
  } catch (error) {
    if (createdHere) {
      await rm(plan.dest, { recursive: true, force: true });
    }
    throw error;
  }
}

async function updateRepo(plan: SyncRepoPlan): Promise<void> {
  // Fetch without --depth so a shallow clone can fast-forward onto new commits.
  // A depth-limited fetch of only the new tip can look like unrelated history.
  await runGit(["-C", plan.dest, "fetch", "--tags", "--", "origin"]);

  if (plan.ref) {
    await checkoutRef(plan.dest, plan.ref, plan.depth);
    return;
  }

  const branch = await defaultRemoteBranch(plan.dest);
  await checkoutAndFastForward(plan.dest, branch);
}

async function checkoutRef(dest: string, ref: string, depth: number): Promise<void> {
  if (looksLikeCommitSha(ref)) {
    await ensureCommitAvailable(dest, ref, depth);
    await runGit(["-C", dest, "checkout", "--detach", ref]);
    await assertHeadMatchesRef(dest, ref);
    return;
  }

  const remoteBranch = await tryGit(dest, ["rev-parse", "--verify", `refs/remotes/origin/${ref}`]);
  if (remoteBranch) {
    await checkoutAndFastForward(dest, ref);
    return;
  }

  const tag = await tryGit(dest, ["rev-parse", "--verify", `refs/tags/${ref}`]);
  if (tag) {
    await runGit(["-C", dest, "checkout", "--detach", ref]);
    return;
  }

  const local = await tryGit(dest, ["rev-parse", "--verify", ref]);
  if (local) {
    await runGit(["-C", dest, "checkout", "--detach", ref]);
    return;
  }

  await ensureCommitAvailable(dest, ref, depth);
  await runGit(["-C", dest, "checkout", "--detach", ref]);
}

async function ensureCommitAvailable(dest: string, ref: string, depth: number): Promise<void> {
  if (await hasCommit(dest, ref)) {
    return;
  }

  if (depth > 0) {
    try {
      await runGit(["-C", dest, "fetch", "--depth", String(depth), "--", "origin", ref]);
      if (await hasCommit(dest, ref)) {
        return;
      }
    } catch {
      // Some remotes reject shallow fetches of a raw SHA; fall back to a full fetch.
    }
  }

  try {
    await runGit(["-C", dest, "fetch", "--unshallow", "--", "origin"]);
  } catch {
    await runGit(["-C", dest, "fetch", "--", "origin"]);
  }
  if (!(await hasCommit(dest, ref))) {
    await runGit(["-C", dest, "fetch", "--", "origin", ref]);
  }
  if (!(await hasCommit(dest, ref))) {
    throw new Error(`Could not fetch requested ref ${ref} into ${dest}`);
  }
}

async function hasCommit(dest: string, ref: string): Promise<boolean> {
  try {
    await runGit(["-C", dest, "cat-file", "-e", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function assertHeadMatchesRef(dest: string, ref: string): Promise<void> {
  const head = await gitStdout(["-C", dest, "rev-parse", "HEAD"]);
  const resolved = await gitStdout(["-C", dest, "rev-parse", ref]);
  if (head !== resolved) {
    throw new Error(`Checked out ${head} in ${dest}, expected ${resolved} for ref ${ref}`);
  }
}

async function checkoutAndFastForward(dest: string, branch: string): Promise<void> {
  const localBranch = await tryGit(dest, ["show-ref", "--verify", `refs/heads/${branch}`]);
  if (localBranch) {
    await runGit(["-C", dest, "checkout", branch]);
  } else {
    await runGit(["-C", dest, "checkout", "-b", branch, "--track", `origin/${branch}`]);
  }
  const upstream = await tryGit(dest, ["rev-parse", "--verify", `refs/remotes/origin/${branch}`]);
  if (upstream) {
    await runGit(["-C", dest, "merge", "--ff-only", `origin/${branch}`]);
  }
}

async function defaultRemoteBranch(dest: string): Promise<string> {
  const symbolic = await tryGit(dest, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (symbolic) {
    return symbolic.replace(/^refs\/remotes\/origin\//, "");
  }
  try {
    await runGit(["-C", dest, "remote", "set-head", "origin", "--auto"]);
    const refreshed = await gitStdout(["-C", dest, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    return refreshed.replace(/^refs\/remotes\/origin\//, "");
  } catch {
    const current = await tryGit(dest, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (current && current !== "HEAD") {
      return current;
    }
    throw new Error(`Could not determine default branch for ${dest}`);
  }
}

async function validateExistingCheckout(plan: SyncRepoPlan, dryRun: boolean): Promise<string | undefined> {
  let info;
  try {
    info = await stat(plan.dest);
  } catch {
    return `Destination disappeared during sync: ${plan.dest}`;
  }
  if (!info.isDirectory()) {
    return `Refusing to overwrite existing non-directory path ${plan.dest}`;
  }
  if (!(await isGitWorkTree(plan.dest))) {
    return `Refusing to overwrite existing non-git directory ${plan.dest}`;
  }
  if (await isDirtyWorkTree(plan.dest, { noOptionalLocks: dryRun })) {
    return `Refusing to update dirty working tree ${plan.dest}; commit or stash local changes first`;
  }
  const origin = await readOriginUrl(plan.dest);
  if (!origin) {
    return `Existing checkout ${plan.dest} has no origin remote`;
  }
  if (!urlsMatch(origin, plan.url)) {
    return `Existing checkout ${plan.dest} origin ${redactUrl(origin)} does not match config URL ${redactUrl(plan.url)}`;
  }
  return undefined;
}

function urlsMatch(left: string, right: string): boolean {
  const leftLocal = localPathFromUrl(left);
  const rightLocal = localPathFromUrl(right);
  if (leftLocal && rightLocal) {
    return path.resolve(leftLocal) === path.resolve(rightLocal);
  }
  return normalizeRemote(left) === normalizeRemote(right);
}

function normalizeRemote(url: string): string {
  return url.replace(/\/+$/, "").replace(/\.git$/i, "");
}

function looksLikeCommitSha(ref: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(ref);
}

async function tryGit(dest: string, args: string[]): Promise<string | undefined> {
  try {
    return await gitStdout(["-C", dest, ...args]);
  } catch {
    return undefined;
  }
}

export async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      results[index] = await fn(item, index);
    }
  }

  const workers = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}
