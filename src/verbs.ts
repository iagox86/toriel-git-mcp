// Typed write verbs: git_add and git_commit. Unlike the git_write facade, which takes any argv, each of these takes a few named
// fields and builds its own argv, so a permission layer can grant them as a class ("an agent may commit") without granting reset,
// rebase or branch -D. Nothing a caller sends becomes a flag: paths always follow `--`, the message is the value of `-m`, and the
// fixed parts (no --amend, no --allow-empty, no -a, no --no-verify) are not options at all. Pure, so it is unit tested directly.

/** The most paths one call may name, and the longest one: a bound on argv, not a statement about repositories. */
export const MAX_PATHS = 1000;
export const MAX_PATH_LENGTH = 4096;
/** The longest commit message, in bytes. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * Config `git_commit` runs with unless the server was started with --hooks. A hook is a program the repository names, and
 * the tracked ones (husky, .githooks) are files an agent can edit; running them from a verb granted as a class would let an
 * agent run what it wrote. Pointing hooksPath at /dev/null makes every hook lookup fail, which git treats as "no hook".
 */
export const HOOKS_OFF: readonly string[] = ["core.hooksPath=/dev/null"];

export type VerbName = "git_add" | "git_commit";

export interface Verb {
  name: VerbName;
  description: string;
  annotations: Record<string, unknown>;
  /** The fields besides `repo`, which every verb takes and the server resolves. */
  properties: Record<string, unknown>;
  required: readonly string[];
  /** The git arguments (after -C <repo>) and the `-c` config for them, or why the call is refused. */
  build(args: Record<string, unknown>, options: { hooks: boolean }): { argv: string[]; config: string[] } | { error: string };
}

function pathsOf(value: unknown, required: boolean): { paths: string[] } | { error: string } {
  if (value === undefined) {
    return required ? { error: "paths is required: a non-empty array of paths relative to the repository" } : { paths: [] };
  }
  if (!Array.isArray(value) || !value.every((p) => typeof p === "string")) {
    return { error: 'paths must be an array of strings, e.g. ["src/a.ts", "README.md"]' };
  }
  if (required && value.length === 0) {
    return { error: 'paths must not be empty (use ["."] for everything under the repository)' };
  }
  if (value.length > MAX_PATHS) {
    return { error: `at most ${MAX_PATHS} paths per call (got ${value.length})` };
  }
  for (const p of value as string[]) {
    if (p === "" || p.length > MAX_PATH_LENGTH || p.includes("\0")) {
      return { error: `a path must be 1-${MAX_PATH_LENGTH} characters with no NUL byte` };
    }
  }
  return { paths: value as string[] };
}

/** Refuse a field the verb does not have: `args` and friends are how an agent would try to smuggle in a flag. */
function unknownField(args: Record<string, unknown>, allowed: readonly string[], verb: string): string | undefined {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? `${verb} takes ${allowed.join(", ")} and nothing else (got ${extra.join(", ")})` : undefined;
}

const REPO_PROPERTY = {
  type: "string",
  description: "Path to the repository or worktree to operate on (absolute or ~-prefixed). Omit only when the server was started with --repository.",
} as const;

export const VERBS: readonly Verb[] = [
  {
    name: "git_add",
    description:
      "Stage files: git add -- <paths>. Paths are relative to the repository; use [\".\"] for everything. Takes no flags (no -f, -A, -p, -u). Deletions are staged with the same call naming the deleted path.",
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    properties: {
      paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_PATHS, description: "Paths to stage, relative to the repository." },
    },
    required: ["paths"],
    build(args) {
      const bad = unknownField(args, ["paths", "repo"], "git_add");
      if (bad) {
        return { error: bad };
      }
      const p = pathsOf(args.paths, true);
      if ("error" in p) {
        return p;
      }
      return { argv: ["add", "--", ...p.paths], config: [] };
    },
  },
  {
    name: "git_commit",
    description:
      "Commit what is staged: git commit -m <message>. With paths, commit only those paths' current content (stage new files with git_add first). No --amend, no --allow-empty, no -a, no signing flags; git hooks do not run unless the server was started with --hooks. An empty commit is an error.",
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    properties: {
      message: { type: "string", minLength: 1, description: "The commit message, subject and body." },
      paths: { type: "array", items: { type: "string" }, maxItems: MAX_PATHS, description: "Commit only these paths (relative to the repository). Omit to commit the staged changes." },
    },
    required: ["message"],
    build(args, options) {
      const bad = unknownField(args, ["message", "paths", "repo"], "git_commit");
      if (bad) {
        return { error: bad };
      }
      const message = args.message;
      if (typeof message !== "string" || message.trim() === "") {
        return { error: "message is required: a non-empty string" };
      }
      if (message.includes("\0") || Buffer.byteLength(message, "utf8") > MAX_MESSAGE_BYTES) {
        return { error: `the message must have no NUL byte and be at most ${MAX_MESSAGE_BYTES} bytes` };
      }
      const p = pathsOf(args.paths, false);
      if ("error" in p) {
        return p;
      }
      return {
        argv: ["commit", "-m", message, ...(p.paths.length > 0 ? ["--", ...p.paths] : [])],
        config: options.hooks ? [] : [...HOOKS_OFF],
      };
    },
  },
];

export function verbNamed(name: unknown): Verb | undefined {
  return VERBS.find((v) => v.name === name);
}

export { REPO_PROPERTY };
