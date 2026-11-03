import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizeEnv } from "../src/git.ts";

test("sanitizeEnv strips git variables that override the pin or smuggle config", () => {
  const env = sanitizeEnv({
    HOME: "/home/t",
    PATH: "/usr/bin",
    GIT_DIR: "/etc",
    GIT_WORK_TREE: "/etc",
    GIT_INDEX_FILE: "/tmp/x",
    GIT_CONFIG_GLOBAL: "/evil",
    GIT_CONFIG_PARAMETERS: "x",
    GIT_SSH_COMMAND: "evil",
    GIT_PROTOCOL: "v2",
  });
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_WORK_TREE, undefined);
  assert.equal(env.GIT_INDEX_FILE, undefined);
  assert.equal(env.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(env.GIT_SSH_COMMAND, undefined);
  assert.equal(env.GIT_PROTOCOL, undefined);
  assert.equal(env.HOME, "/home/t");
  assert.equal(env.PATH, "/usr/bin");
});

test("sanitizeEnv makes the child non-interactive", () => {
  const env = sanitizeEnv({ EDITOR: "nvim", VISUAL: "code" });
  // An editor launched by git would hang the server; force the no-op editor
  // even though generic EDITOR/VISUAL survive sanitization.
  assert.equal(env.GIT_EDITOR, "true");
  assert.equal(env.GIT_SEQUENCE_EDITOR, "true");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(env.GIT_PAGER, "cat");
});

test("sanitizeEnv drops undefined values instead of passing them through", () => {
  const env = sanitizeEnv({ FOO: undefined, BAR: "1" });
  assert.equal("FOO" in env, false);
  assert.equal(env.BAR, "1");
});
