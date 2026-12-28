import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactSecrets } from "./redact.js";

const execFileAsync = promisify(execFile);

export interface GitResult {
  stdout: string;
  stderr: string;
}

export class GitError extends Error {
  readonly args: string[];
  readonly stderr: string;

  constructor(message: string, args: string[], stderr: string) {
    super(message);
    this.name = "GitError";
    this.args = args;
    this.stderr = stderr;
  }
}

export async function runGit(args: string[], cwd?: string): Promise<GitResult> {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "echo",
        GC_AUTO: "0",
      },
    });
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const stderr = redactSecrets(err.stderr ?? err.message ?? "git command failed");
    const rendered = ["git", ...args.map((arg) => redactSecrets(arg))].join(" ");
    throw new GitError(`Git command failed: ${rendered}\n${stderr}`.trim(), args, stderr);
  }
}

export async function gitStdout(args: string[], cwd?: string): Promise<string> {
  const result = await runGit(args, cwd);
  return result.stdout.trim();
}

export async function isGitWorkTree(dir: string): Promise<boolean> {
  try {
    const value = await gitStdout(["-C", dir, "rev-parse", "--is-inside-work-tree"]);
    return value === "true";
  } catch {
    return false;
  }
}

export async function isDirtyWorkTree(dir: string, options: { noOptionalLocks?: boolean } = {}): Promise<boolean> {
  const args = options.noOptionalLocks
    ? ["--no-optional-locks", "-C", dir, "status", "--porcelain"]
    : ["-C", dir, "status", "--porcelain"];
  const status = await gitStdout(args);
  return status.length > 0;
}

export async function readOriginUrl(dir: string): Promise<string | undefined> {
  try {
    return await gitStdout(["-C", dir, "remote", "get-url", "origin"]);
  } catch {
    return undefined;
  }
}
