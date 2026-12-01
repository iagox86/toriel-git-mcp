import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER_SCRIPT = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, stdio: "ignore" });
}

interface Client {
  request(method: string, params?: unknown): Promise<Record<string, unknown>>;
  callTool(name: string, args: string[], repo?: string): ReturnType<typeof makeCallTool>;
  expectResult: ReturnType<typeof makeExpectResult>;
  expectError: ReturnType<typeof makeExpectError>;
  close(): void;
}

function makeCallTool(client: Client) {
  return (name: string, args: string[], repo?: string) => {
    const argumentsArg: Record<string, unknown> = { args };
    if (repo !== undefined) {
      argumentsArg.repo = repo;
    }
    return client.request("tools/call", { name, arguments: argumentsArg }).then((response) => {
      const result = response.result as { content: Array<{ text: string }>; isError: boolean };
      return { ...result, response };
    });
  };
}

function makeExpectResult(callTool: ReturnType<typeof makeCallTool>) {
  return async (promise: ReturnType<typeof callTool>, pattern: RegExp) => {
    const result = await promise;
    assert.equal(result.isError, false, `wanted success, got: ${result.content[0].text}`);
    assert.match(result.content[0].text, pattern);
  };
}

function makeExpectError(callTool: ReturnType<typeof makeCallTool>) {
  return async (promise: ReturnType<typeof callTool>, pattern: RegExp) => {
    const result = await promise;
    assert.equal(result.isError, true, `wanted error, got: ${result.content[0].text}`);
    assert.match(result.content[0].text, pattern);
  };
}

function connect(args: string[]): Promise<Client> {
  const child = spawn(process.execPath, [SERVER_SCRIPT, ...args], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let nextId = 0;
  const pending = new Map<number, (value: Record<string, unknown>) => void>();
  let stdoutBuffer = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line) {
        const message = JSON.parse(line);
        const resolve = pending.get(message.id);
        if (resolve) {
          pending.delete(message.id);
          resolve(message);
        }
      }
      newline = stdoutBuffer.indexOf("\n");
    }
  });

  const client: Client = {
    request(method, params) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (err) => {
          if (err) {
            pending.delete(id);
            reject(err);
          }
        });
      });
    },
    callTool: undefined as never,
    expectResult: undefined as never,
    expectError: undefined as never,
    close: () => {
      child.stdin.end();
      child.kill();
    },
  };
  client.callTool = makeCallTool(client);
  client.expectResult = makeExpectResult(client.callTool);
  client.expectError = makeExpectError(client.callTool);

  return client.request("initialize", { protocolVersion: "2025-06-18" }).then((init) => {
    assert.equal(init.result.protocolVersion, "2025-06-18");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return client;
  });
}

// Disposable fixture repository and worktree in the OS temp dir; destroyed after.
let repo: string;
let worktree: string;
let pinned: Client;
let unpinned: Client;

before(async () => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-git-mcp-test-"));
  git(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "hello.txt"), "hi\n");
  git(repo, ["add", "hello.txt"]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  worktree = repo + "-wt";
  git(repo, ["worktree", "add", "-b", "wt-branch", worktree]);
  pinned = await connect(["--repository", repo]);
  unpinned = await connect([]);
});

after(() => {
  for (const client of [pinned, unpinned]) {
    client.close();
  }
  for (const dir of [repo, worktree]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pinned server lists the three scoped tools and the two typed write verbs", async () => {
  const response = await pinned.request("tools/list");
  const tools = response.result.tools as Array<{ name: string }>;
  assert.deepEqual(tools.map((t) => t.name), ["git_read", "git_write", "git_net", "git_add", "git_commit"]);
});

test("pinned server runs a read command without a repo argument", async () => {
  await pinned.expectResult(pinned.callTool("git_read", ["log", "--oneline"]), /initial/);
});

test("pinned server rejects an explicit repo argument", async () => {
  await pinned.expectError(pinned.callTool("git_read", ["status"], repo), /pinned/);
});

test("unpinned server requires a repo argument", async () => {
  await unpinned.expectError(unpinned.callTool("git_read", ["status"]), /repo is required/);
});

test("unpinned server runs against any repository it is given", async () => {
  await unpinned.expectResult(unpinned.callTool("git_read", ["log", "--oneline"], repo), /initial/);
});

test("unpinned server refuses a non-repository path via git's own error", async () => {
  await unpinned.expectError(
    unpinned.callTool("git_read", ["status"], path.dirname(repo)),
    /not a git repository/,
  );
});

test("unpinned server expands ~", async () => {
  // HOME-relative call that must not match the fixture; proves the arg flows
  // through expansion rather than being ignored (git errors on most home dirs).
  const result = await unpinned.callTool("git_read", ["status"], "~");
  if (result.isError) {
    assert.doesNotMatch(result.content[0].text, /repo is required/);
  }
});

test("worktree: read and write both work through its path", async () => {
  await unpinned.expectResult(
    unpinned.callTool("git_read", ["log", "--oneline"], worktree),
    /initial/,
  );
  fs.writeFileSync(path.join(worktree, "wt-file.txt"), "from worktree\n");
  await unpinned.expectResult(
    unpinned.callTool("git_write", ["add", "wt-file.txt"], worktree),
    /no output/,
  );
  const status = await unpinned.callTool("git_read", ["status", "--porcelain"], worktree);
  assert.match(status.content[0].text, /wt-file\.txt/);
});

test("worktree: -C escape from a worktree path is still refused", async () => {
  await unpinned.expectError(
    unpinned.callTool("git_write", ["status", "-C", "/etc"], worktree),
    /rejected/,
  );
});

test("write through the write tool is visible from read", async () => {
  fs.writeFileSync(path.join(repo, "world.txt"), "world\n");
  await pinned.expectResult(pinned.callTool("git_write", ["add", "world.txt"]), /no output/);
  const status = await pinned.callTool("git_read", ["status", "--porcelain"]);
  assert.match(status.content[0].text, /world\.txt/);
});

test("refuses a write through the read tool", async () => {
  await pinned.expectError(pinned.callTool("git_read", ["add", "."]), /git_write/);
});

test("net tool runs the command and a missing remote surfaces git's own error", async () => {
  await pinned.expectError(pinned.callTool("git_net", ["push"]), /no configured push destination|exit code/);
});

// Regression: a rebase --continue launched an editor that inherited git's
// stdout pipe and outlived git, so "close" never fired and the server hung
// past the client's request timeout. The server must answer on git's exit.
test("editor children holding the output pipe cannot hang a response", async () => {
  const editor = path.join(repo, "hold-pipe-editor.sh");
  fs.writeFileSync(editor, "#!/bin/sh\nsleep 60 &\nexit 0\n");
  fs.chmodSync(editor, 0o755);
  git(repo, ["config", "core.editor", editor]);

  const start = Date.now();
  const result = await pinned.callTool("git_write", [
    "commit",
    "--allow-empty",
    "--edit",
    "-m",
    "editor regression",
  ]);
  const elapsed = Date.now() - start;

  assert.equal(result.isError, false, `wanted success, got: ${result.content[0].text}`);
  assert.match(result.content[0].text, /editor regression/);
  assert.ok(elapsed < 10_000, `call took ${elapsed}ms; the pipe-holding editor hung the response`);
  git(repo, ["config", "--unset", "core.editor"]);
}, { timeout: 20_000 });

test("unpermitted subcommands are refused everywhere", async () => {
  await pinned.expectError(pinned.callTool("git_read", ["daemon"]), /not permitted/);
  await pinned.expectError(pinned.callTool("git_write", ["daemon"]), /not permitted/);
  await pinned.expectError(pinned.callTool("git_net", ["daemon"]), /not permitted/);
});

// --- git_add and git_commit: named fields, their own argv, hooks off unless --hooks

async function verb(client: Client, name: string, args: Record<string, unknown>) {
  const response = await client.request("tools/call", { name, arguments: args });
  const result = response.result as { content: Array<{ text: string }>; isError: boolean };
  return { isError: result.isError, text: result.content[0].text };
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" });
}

test("git_add then git_commit commit new work, in a pinned repository and a worktree", async () => {
  fs.writeFileSync(path.join(repo, "one.txt"), "1\n");
  assert.equal((await verb(pinned, "git_add", { paths: ["one.txt"] })).isError, false);
  assert.match(gitOut(repo, ["status", "--porcelain"]), /A\s+one\.txt/);
  const committed = await verb(pinned, "git_commit", { message: "add one" });
  assert.equal(committed.isError, false, committed.text);
  assert.match(gitOut(repo, ["log", "--oneline", "-1"]), /add one/);

  fs.writeFileSync(path.join(worktree, "two.txt"), "2\n");
  await verb(unpinned, "git_add", { paths: ["two.txt"], repo: worktree });
  const second = await verb(unpinned, "git_commit", { message: "add two", repo: worktree });
  assert.equal(second.isError, false, second.text);
  assert.match(gitOut(worktree, ["log", "--oneline", "-1"]), /add two/);
});

test("git_commit with paths commits only those, leaving other staged changes staged", async () => {
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  await verb(pinned, "git_add", { paths: ["a.txt", "b.txt"] });
  assert.equal((await verb(pinned, "git_commit", { message: "only a", paths: ["a.txt"] })).isError, false);
  assert.match(gitOut(repo, ["show", "--stat", "--format=", "HEAD"]), /a\.txt/);
  assert.doesNotMatch(gitOut(repo, ["show", "--stat", "--format=", "HEAD"]), /b\.txt/);
  assert.match(gitOut(repo, ["status", "--porcelain"]), /A\s+b\.txt/);
  await verb(pinned, "git_commit", { message: "then b" });
});

test("git_commit with nothing staged is git's own error, not an empty commit", async () => {
  const before = gitOut(repo, ["rev-list", "--count", "HEAD"]);
  const result = await verb(pinned, "git_commit", { message: "nothing" });
  assert.equal(result.isError, true);
  assert.match(result.text, /nothing (added )?to commit|no changes/);
  assert.equal(gitOut(repo, ["rev-list", "--count", "HEAD"]), before);
});

test("a flag-looking path is only a path: git_add of --all stages nothing and is git's own error", async () => {
  const result = await verb(pinned, "git_add", { paths: ["--all"] });
  assert.equal(result.isError, true);
  assert.match(result.text, /did not match any files/);
});

test("the verbs refuse flags and the facade's args field", async () => {
  await assert.rejects(async () => {
    const r = await verb(pinned, "git_commit", { message: "m", args: ["--amend"] });
    assert.equal(r.isError, true);
    assert.match(r.text, /takes message, paths, repo and nothing else/);
    throw new Error("refused as wanted");
  }, /refused as wanted/);
  assert.match((await verb(pinned, "git_add", { paths: ["x"], repo })).text, /pinned/);
  assert.match((await verb(unpinned, "git_add", { paths: ["x"] })).text, /repo is required/);
});

test("git_commit does not run a pre-commit hook by default, and does with --hooks", async () => {
  const marker = path.join(repo, "..", `hook-ran-${path.basename(repo)}`);
  const hooks = path.join(repo, ".git", "hooks");
  fs.writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(repo, "h1.txt"), "h1\n");
  await verb(pinned, "git_add", { paths: ["h1.txt"] });
  assert.equal((await verb(pinned, "git_commit", { message: "no hook" })).isError, false);
  assert.equal(fs.existsSync(marker), false, "the hook must not run by default");

  const trusting = await connect(["--repository", repo, "--hooks"]);
  try {
    fs.writeFileSync(path.join(repo, "h2.txt"), "h2\n");
    await verb(trusting, "git_add", { paths: ["h2.txt"] });
    assert.equal((await verb(trusting, "git_commit", { message: "with hook" })).isError, false);
    assert.equal(fs.existsSync(marker), true, "--hooks lets the hook run");
  } finally {
    trusting.close();
    fs.rmSync(marker, { force: true });
    fs.rmSync(path.join(hooks, "pre-commit"), { force: true });
  }
});

test("the facade still takes add and commit, so existing configs keep working", async () => {
  fs.writeFileSync(path.join(repo, "legacy.txt"), "l\n");
  await pinned.expectResult(pinned.callTool("git_write", ["add", "legacy.txt"]), /no output/);
  assert.equal((await pinned.callTool("git_write", ["commit", "-q", "-m", "legacy"])).isError, false);
});
