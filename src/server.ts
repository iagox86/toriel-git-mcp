import { homedir } from "node:os";
import path from "node:path";
import { formatGitResult, runGit } from "./git.ts";
import { classify, floorViolation, type GitClass } from "./policy.ts";
import { invalidParams, type RpcHandler } from "./protocol.ts";
import { REPO_PROPERTY, VERBS, verbNamed } from "./verbs.ts";

export interface ServerOptions {
  /** Let git_commit run the repository's hooks (--hooks). Off by default: a hook is a program the repository names. */
  hooks?: boolean;
}

interface ToolSpec {
  name: string;
  gitClass: GitClass;
  description: string;
  annotations: Record<string, unknown>;
}

const ARGS_SCHEMA = {
  type: "object",
  properties: {
    args: {
      type: "array",
      items: { type: "string" },
      description:
        'git arguments, first element is the subcommand, e.g. ["log", "--oneline", "-5"]. Passed to git as argv, never through a shell.',
    },
    repo: {
      type: "string",
      description:
        "Path to the repository or worktree to operate on (absolute or ~-prefixed). Omit only when the server was started with --repository.",
    },
  },
  required: ["args"],
  additionalProperties: false,
} as const;

export function expandRepoPath(input: string): string {
  if (input === "~") {
    return homedir();
  }
  if (input.startsWith("~/")) {
    return path.join(homedir(), input.slice(2));
  }
  return path.resolve(input);
}

export function buildTools(repo?: string): ToolSpec[] {
  const scope = repo
    ? `All commands run in the pinned repository ${repo}; do not pass repo.`
    : "Every call must pass repo: a path to the repository or worktree to operate on (absolute or ~-prefixed).";
  return [
    {
      name: "git_read",
      gitClass: "read",
      description:
        `Run a read-only git command: status, log, diff, show, blame, branch (list forms), tag (list forms), stash list/show, config --get/--list, grep, rev-parse, ls-files, and similar. Mutating and network subcommands are rejected. ${scope}`,
      annotations: { readOnlyHint: true },
    },
    {
      name: "git_write",
      gitClass: "write",
      description:
        `Run a repository-mutating git command: restore, switch, checkout, reset, revert, cherry-pick, rebase, merge, stash (push/pop/apply), branch/tag deletion or creation, and similar. No network operations. For plain staging and committing prefer git_add and git_commit, which take named fields instead of arguments. ${scope}`,
      annotations: { destructiveHint: true },
    },
    {
      name: "git_net",
      gitClass: "net",
      description:
        `Run a network git command: push, pull, fetch, ls-remote, clone, submodule. Typically gated behind an approval rule in the permission config. ${scope}`,
      annotations: { destructiveHint: true, openWorldHint: true },
    },
  ];
}

/** The repository a call runs in: the pinned one, or the one the call names; or why neither works. */
function resolveRepo(pinned: string | undefined, requested: unknown): { path: string } | { error: string } {
  if (pinned) {
    return requested !== undefined ? { error: `this server is pinned to ${pinned}; omit the repo argument` } : { path: pinned };
  }
  if (typeof requested !== "string" || requested.trim() === "") {
    return { error: 'repo is required: pass the path to the repository or worktree, e.g. { args: ["status"], repo: "/home/me/project" }' };
  }
  return { path: expandRepoPath(requested) };
}

export function createHandler(repo?: string, options: ServerOptions = {}): RpcHandler {
  const tools = buildTools(repo);
  const verbScope = repo ? `All commands run in the pinned repository ${repo}; do not pass repo.` : "Every call must pass repo: a path to the repository or worktree to operate on (absolute or ~-prefixed).";
  return (method: string, params: unknown) => {
    if (method === "tools/list") {
      return {
        tools: [
          ...tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: ARGS_SCHEMA,
            annotations: tool.annotations,
          })),
          ...VERBS.map((verb) => ({
            name: verb.name,
            description: `${verb.description} ${verbScope}`,
            inputSchema: {
              type: "object",
              properties: { ...verb.properties, repo: REPO_PROPERTY },
              required: verb.required,
              additionalProperties: false,
            },
            annotations: verb.annotations,
          })),
        ],
      };
    }

    const { name, arguments: args } = params as {
      name?: unknown;
      arguments?: { args?: unknown };
    };
    const verb = verbNamed(name);
    if (verb) {
      const fields = (args ?? {}) as Record<string, unknown>;
      const where = resolveRepo(repo, fields.repo);
      if ("error" in where) {
        return errorResult(where.error);
      }
      const built = verb.build(fields, { hooks: options.hooks === true });
      if ("error" in built) {
        return errorResult(built.error);
      }
      return runGit(where.path, built.argv, { config: built.config }).then((result) => {
        const { text, isError } = formatGitResult(result);
        return { content: [{ type: "text", text }], isError };
      });
    }
    const spec = tools.find((tool) => tool.name === name);
    if (!spec) {
      return errorResult(`unknown tool: ${String(name)}`);
    }
    const argv = args?.args;
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string")) {
      throw invalidParams("args must be a non-empty array of strings, e.g. { args: [\"status\"] }");
    }
    const [cmd, ...rest] = argv;
    if (cmd.startsWith("-")) {
      return errorResult(
        `the first argument must be the git subcommand, not an option (got "${cmd}")`,
      );
    }

    let repoPath: string;
    const requested = (args?.repo as unknown) ?? undefined;
    if (repo) {
      if (requested !== undefined) {
        return errorResult(
          `this server is pinned to ${repo}; omit the repo argument`,
        );
      }
      repoPath = repo;
    } else {
      if (typeof requested !== "string" || requested.trim() === "") {
        return errorResult(
          'repo is required: pass the path to the repository or worktree, e.g. { args: ["status"], repo: "/home/me/project" }',
        );
      }
      repoPath = expandRepoPath(requested);
    }

    const violation = floorViolation(argv);
    if (violation) {
      return errorResult(
        `argument "${violation}" is rejected: it can escape the pinned repository, inject config, or invoke transport helpers`,
      );
    }

    const actual = classify(cmd, rest);
    if (actual === null) {
      return errorResult(`git subcommand "${cmd}" is not permitted by this server`);
    }
    if (actual !== spec.gitClass) {
      const owner = tools.find((tool) => tool.gitClass === actual)?.name ?? actual;
      return errorResult(
        `"${cmd}" with these arguments is a ${actual} operation; call ${owner} instead`,
      );
    }

    return runGit(repoPath, argv).then((result) => {
      const { text, isError } = formatGitResult(result);
      return { content: [{ type: "text", text }], isError };
    });
  };
}

function errorResult(text: string): { content: [{ type: "text"; text: string }]; isError: true } {
  return { content: [{ type: "text", text }], isError: true };
}
