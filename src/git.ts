import { spawn } from "node:child_process";

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  error?: string;
}

// git trusts a handful of environment variables for exactly the things this
// server pins (repo location, config, transport helpers). Strip them so a
// hostile environment cannot override the -C pin or smuggle config in.
const STRIPPED_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_PROXY_COMMAND",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_PROTOCOL",
  "GIT_ASKPASS",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_NAMESPACE",
  "GIT_ALLOW_PROTOCOL",
  "GIT_COMMON_DIR",
]);

export function sanitizeEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !STRIPPED_ENV.has(key)) {
      env[key] = value;
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_PAGER = "cat";
  env.PAGER = "cat";
  // This server has no terminal and no user watching it: an editor that
  // launches here either fails or hangs forever. git falls back to VISUAL/
  // EDITOR/vi when GIT_EDITOR is merely unset, so force a no-op editor
  // instead - editor-driven flows (rebase --continue, commit --edit) then
  // keep their default messages and return immediately.
  env.GIT_EDITOR = "true";
  env.GIT_SEQUENCE_EDITOR = "true";
  return env;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 512 * 1024;

export async function runGit(
  repo: string,
  args: readonly string[],
  options: { timeoutMs?: number; config?: readonly string[] } = {},
): Promise<GitResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let done = false;

    // shell: false and an argv array - nothing here is ever interpreted by a
    // shell, and -C is prepended by us, not the caller. `config` is the
    // server's own (a verb's fixed -c key=value pairs), never from input.
    const configArgs = (options.config ?? []).flatMap((c) => ["-c", c]);
    const child = spawn("git", [...configArgs, "-C", repo, ...args], {
      shell: false,
      env: sanitizeEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const collect = (chunk: Buffer, current: string): string => {
      if (truncated) {
        return current;
      }
      const next = current + chunk.toString("utf8");
      if (Buffer.byteLength(next, "utf8") > MAX_OUTPUT_BYTES) {
        truncated = true;
        child.kill("SIGKILL");
        return next.slice(0, Math.max(0, MAX_OUTPUT_BYTES));
      }
      return next;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = collect(chunk, stdout);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = collect(chunk, stderr);
    });

    const timer = setTimeout(() => {
      truncated = true;
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    const finish = (result: GitResult) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.on("error", (err) => {
      finish({ code: null, stdout, stderr, truncated, timedOut: false, error: String(err) });
    });
    child.on("exit", (code) => {
      // git exits, but children it spawned (an editor, say) can inherit our
      // stdout/stderr pipes and keep them open, in which case "close" never
      // fires and we would hang past the caller's request timeout. Answer on
      // exit; a late "close" simply loses whatever dribbled in after.
      const grace = setTimeout(() => {
        finish({ code, stdout, stderr, truncated, timedOut });
      }, 250);
      grace.unref?.();
    });
    child.on("close", (code) => {
      finish({ code, stdout, stderr, truncated, timedOut });
    });
  });
}

export function formatGitResult(result: GitResult): { text: string; isError: boolean } {
  if (result.error) {
    return { text: `git failed to start: ${result.error}`, isError: true };
  }
  const parts: string[] = [];
  if (result.stdout) {
    parts.push(result.stdout);
  }
  if (result.code !== 0) {
    let tail = `exit code ${result.code ?? "unknown"}`;
    if (result.timedOut) {
      tail += " (timed out)";
    }
    if (result.stderr) {
      tail += `\nstderr:\n${result.stderr}`;
    }
    parts.push(tail);
  } else if (result.stderr) {
    parts.push(`stderr:\n${result.stderr}`);
  }
  if (result.truncated) {
    parts.push("(output truncated)");
  }
  return { text: parts.join("\n") || "(no output)", isError: result.code !== 0 };
}
