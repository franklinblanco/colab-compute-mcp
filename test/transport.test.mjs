import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checked } from "../dist/process.js";
import { makeTransport, publishArtifacts, workspaceFileList } from "../dist/transport.js";
import { runSchema } from "../dist/tools.js";
import { until } from "./client.mjs";

const signal = new AbortController().signal;

test("rejects path traversal, control paths, unsafe env names, and missing workspaces", () => {
  for (const path of ["../outside", "/tmp/a", "nested/../file", ".GiT/config", "C:/a", "sub\\file", "a\0b"]) {
    assert.equal(runSchema.safeParse({ command: "true", cwd: path, syncWorkspace: false }).success, false);
    assert.equal(runSchema.safeParse({ command: "true", artifactPaths: [path], workspacePath: "/tmp" }).success, false);
  }
  assert.equal(runSchema.safeParse({ command: "true", workspacePath: "/tmp", artifactPaths: ["."] }).success, false);
  assert.equal(runSchema.safeParse({ command: "true", workspacePath: "./relative" }).success, false);
  assert.equal(runSchema.safeParse({ command: "true" }).success, false);
  assert.equal(runSchema.safeParse({ command: "true", artifactPaths: ["out"], syncWorkspace: false }).success, false);
  for (const key of ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BASH_FUNC_X", "BASH_ENV", "HOME", "A=B", "3FOO"]) {
    assert.equal(runSchema.safeParse({ command: "true", syncWorkspace: false, env: { [key]: "x" } }).success, false);
  }
  const parsed = runSchema.parse({ command: "echo ok", workspacePath: "/tmp", cwd: ".", env: { FLAG: "1" } });
  assert.deepEqual([parsed.hardware, parsed.mode, parsed.timeoutSeconds, parsed.syncWorkspace], ["cpu", "wait", 300, true]);
});

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "colab-mcp-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

test("workspace listing keeps tracked and new files and skips ignored or deleted files and metadata", async (t) => {
  const root = await temp(t);
  execFileSync("git", ["init", "-q", root]);
  await mkdir(join(root, ".t3"));
  await Promise.all([
    writeFile(join(root, ".t3", "metadata"), "local"),
    writeFile(join(root, ".gitignore"), "ignored\n"),
    writeFile(join(root, "tracked"), "tracked"),
    writeFile(join(root, "deleted"), "deleted"),
    writeFile(join(root, "ignored"), "ignored"),
    writeFile(join(root, "new file\nname"), "new"),
  ]);
  execFileSync("git", ["-C", root, "add", "tracked", "deleted"]);
  await rm(join(root, "deleted"));
  await symlink("tracked", join(root, "link"));
  const list = await workspaceFileList(root, process.env, signal);
  assert.deepEqual(list.toString().split("\0").filter(Boolean).sort(), [".gitignore", "link", "new file\nname", "tracked"]);
});

test("artifact publishing refuses source links, hard links, Git metadata and symlink destinations", async (t) => {
  const root = await temp(t);
  const local = join(root, "workspace");
  const stage = join(root, "stage");
  const outside = join(root, "outside");
  await Promise.all([mkdir(stage), mkdir(outside), mkdir(local)]);
  await writeFile(join(outside, "sentinel"), "original");
  await symlink(outside, join(stage, "linked"));
  await assert.rejects(publishArtifacts(stage, local, signal), /conflict/u);
  await rm(join(stage, "linked"));
  await link(join(outside, "sentinel"), join(stage, "hard"));
  await assert.rejects(publishArtifacts(stage, local, signal), /conflict/u);
  await rm(join(stage, "hard"));
  await mkdir(join(stage, ".git"));
  await assert.rejects(publishArtifacts(stage, local, signal), /conflict/u);
  await rm(join(stage, ".git"), { recursive: true });

  await symlink(outside, join(local, "nested"));
  await mkdir(join(stage, "nested"));
  await writeFile(join(stage, "nested", "sentinel"), "updated");
  await assert.rejects(publishArtifacts(stage, local, signal), /conflict/u);
  assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "original");
  await rm(join(local, "nested"));
  await publishArtifacts(stage, local, signal);
  assert.equal(await readFile(join(local, "nested", "sentinel"), "utf8"), "updated");
});

// The transport searches ~/.local/bin first, so fakes there replace the real CLI and SSH.
async function transportFor(root) {
  const home = process.env.HOME;
  process.env.HOME = join(root, "home");
  try {
    return await makeTransport(join(root, "state"));
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
}

// Run stop() against a fake CLI that records its arguments, replaces the state file, and fails.
async function failedStop(t, stateAfter) {
  const root = await temp(t);
  const session = "mcp-0123456789ab";
  const pool = join(root, "state", "pool");
  const bin = join(root, "home", ".local", "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(pool, { recursive: true, mode: 0o700 });
  await writeFile(join(root, "after"), stateAfter);
  await writeFile(join(bin, "colab"), `#!/bin/sh
printf '%s\\n' "$*" >> '${join(root, "calls")}'
cat '${join(root, "after")}' > "$2"
exit 1
`, { mode: 0o755 });
  const state = join(pool, session + ".json");
  await writeFile(state, JSON.stringify({ [session]: { name: session } }));
  await writeFile(state + ".lock", "");
  await writeFile(join(pool, session + ".owner"), String(process.pid));

  const transport = await transportFor(root);
  const error = await transport.stop(session).then(() => undefined, (failure) => failure);
  assert.equal(await readFile(join(root, "calls"), "utf8"), `--config ${state} stop -s ${session}\n`);
  return { error, files: (await readdir(pool)).sort(), session };
}

test("a failed stop is retried while the VM may still be running", async (t) => {
  for (const [name, stateAfter] of [
    ["session still saved", JSON.stringify({ "mcp-0123456789ab": { name: "mcp-0123456789ab" } })],
    ["invalid JSON", "{"],
    ["empty file", ""],
    ["not an object", "[]"],
  ]) {
    await t.test(name, async (t) => {
      const { error, files, session } = await failedStop(t, stateAfter);
      assert.match(error?.message ?? "", /Could not stop the Colab VM/u);
      assert.deepEqual(files, [session + ".json", session + ".json.lock", session + ".owner"]);
    });
  }
});

test("a failed stop clears a session that the CLI already dropped", async (t) => {
  for (const [name, stateAfter] of [
    ["no sessions", "{}"],
    ["only another session", JSON.stringify({ "mcp-ba9876543210": {} })],
  ]) {
    await t.test(name, async (t) => {
      const { error, files } = await failedStop(t, stateAfter);
      assert.equal(error, undefined);
      assert.deepEqual(files, []);
    });
  }
});

// An SSH client passes its stdio to the ControlMaster, which keeps the descriptors open after the
// client dies. A background process that inherits stdio stands in for the master.
async function killHolders(root) {
  const pids = await readFile(join(root, "holders"), "utf8").catch(() => "");
  for (const pid of pids.split("\n").filter(Boolean)) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {
      // The holder already exited.
    }
  }
}
const holdStdio = (root) => `sleep 60 & echo $! >> '${join(root, "holders")}'`;

for (const action of ["prepare", "upload", "run", "artifacts"]) {
  test(`aborting during ${action} settles while the ControlMaster holds the client's stdio`, { timeout: 10_000 }, async (t) => {
    const root = await temp(t);
    t.after(() => killHolders(root));
    const bin = join(root, "home", ".local", "bin");
    const workspace = join(root, "workspace");
    await mkdir(bin, { recursive: true });
    await mkdir(workspace);
    await mkdir(join(root, "state"), { mode: 0o700 });
    await writeFile(join(workspace, "file"), "data");
    await writeFile(join(bin, "ssh"), `#!/bin/sh
case "$*" in
  *"' '${action}' 'job'"*) ;;
  *"' 'upload' 'job'") exec cat > /dev/null ;;
  *) exit 0 ;;
esac
${holdStdio(root)}
: > '${join(root, "stuck")}'
exec sleep 60
`, { mode: 0o755 });
    const transport = await transportFor(root);
    const controller = new AbortController();
    const settled = transport.run("mcp-0123456789ab", "job", runSchema.parse({
      command: "true", workspacePath: workspace, artifactPaths: ["file"],
    }), controller.signal).then(() => "resolved", (reason) => reason);
    await until(async () => (await readdir(root)).includes("stuck"));
    controller.abort("timed_out");
    assert.equal(await settled, "timed_out");
  });
}

test("a command timeout settles when a descendant holds its stdio", { timeout: 10_000 }, async (t) => {
  for (const [name, last] of [["running child", "exec sleep 60"], ["exited child", "exit 0"]]) {
    await t.test(name, async (t) => {
      const root = await temp(t);
      t.after(() => killHolders(root));
      await assert.rejects(checked({ program: "/bin/sh", args: ["-c", `${holdStdio(root)}; ${last}`] },
        "Timed out.", 300), /Timed out/u);
    });
  }
});
