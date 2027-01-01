import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, access, readFile, readdir, lstat, readlink, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { bootstrapApp } from "./app.ts";
import { runInstall } from "./run.ts";
import { emptyLock } from "./lockfile.ts";
import type { SyncReport, TargetHandler } from "./registry.ts";

const execFileAsync = promisify(execFile);

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(args: string[], cwd: string): Promise<void> {
  await execFileAsync("git", args, { cwd, env: gitEnv });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function writeConfig(configDir: string, yaml: string): Promise<void> {
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.yaml"), yaml, "utf-8");
}

// End-to-end through the same seam `install`/`add` use: a manifest pointing at
// a real (local, no network) git dependency, synced by the default "interop"
// harness into .agents/ relative to cwd. This is the automated version of the
// sandboxed HOME/XDG manual verification described in AGENTS.md. Now goes
// through the full `bootstrapApp` composition, not a hand-built ToolConfig —
// cwd/config dir/cache dir are all passed as explicit bootstrap options
// instead of process.chdir()/env var mutation.
test("run/install syncs a project dependency into .agents/ via the default interop harness, and prunes on removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-"));
  try {
    const sourceRepo = join(root, "source");
    await mkdir(join(sourceRepo, "skills", "demo-skill"), { recursive: true });
    await writeFile(join(sourceRepo, "skills", "demo-skill", "SKILL.md"), "# demo skill");
    await mkdir(join(sourceRepo, "agents"), { recursive: true });
    await writeFile(join(sourceRepo, "agents", "demo-agent.md"), "# demo agent");

    await git(["init", "-b", "main"], sourceRepo);
    await git(["add", "."], sourceRepo);
    await git(["commit", "-m", "initial"], sourceRepo);

    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "agents.yaml"), `dependencies:\n  - repo: file://${sourceRepo}\n    ref: main\n`);

    const configDir = join(root, "config");
    await writeConfig(configDir, "clone_method: https\ninstall_method: copy\ntargets:\n  interop: true\n");

    const container = bootstrapApp({
      cwd: projectDir,
      env: process.env,
      configDirOverride: configDir,
      cacheDirOverride: join(root, "cache"),
    });
    const install = container.resolve<() => Promise<void>>("run/install");

    await install();

    const skillPath = join(projectDir, ".agents", "skills", "demo-skill", "SKILL.md");
    const agentPath = join(projectDir, ".agents", "agents", "demo-agent.md");
    assert.equal(await pathExists(skillPath), true);
    assert.equal(await pathExists(agentPath), true);

    // Re-running is idempotent — no errors, files remain in place.
    await install();
    assert.equal(await pathExists(skillPath), true);

    // Removing the dependency prunes what this tool installed.
    await writeFile(join(projectDir, "agents.yaml"), "dependencies: []\n");
    await container.resolve<() => Promise<void>>("run/update")();
    assert.equal(await pathExists(skillPath), false);
    assert.equal(await pathExists(agentPath), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install leaves a hand-authored file with the same name untouched (foreign-file protection)", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-foreign-"));
  try {
    const sourceRepo = join(root, "source");
    await mkdir(join(sourceRepo, "skills", "demo-skill"), { recursive: true });
    await writeFile(join(sourceRepo, "skills", "demo-skill", "SKILL.md"), "# from dependency");
    await git(["init", "-b", "main"], sourceRepo);
    await git(["add", "."], sourceRepo);
    await git(["commit", "-m", "initial"], sourceRepo);

    const projectDir = join(root, "project");
    await mkdir(join(projectDir, ".agents", "skills", "demo-skill"), { recursive: true });
    await writeFile(join(projectDir, ".agents", "skills", "demo-skill", "SKILL.md"), "# hand-authored");
    await writeFile(join(projectDir, "agents.yaml"), `dependencies:\n  - repo: file://${sourceRepo}\n    ref: main\n    agents: false\n`);

    const configDir = join(root, "config");
    await writeConfig(configDir, "clone_method: https\ninstall_method: copy\ntargets:\n  interop: true\n");

    const container = bootstrapApp({
      cwd: projectDir,
      env: process.env,
      configDirOverride: configDir,
      cacheDirOverride: join(root, "cache"),
    });
    await container.resolve<() => Promise<void>>("run/install")();

    const skillFile = join(projectDir, ".agents", "skills", "demo-skill", "SKILL.md");
    const content = await import("node:fs/promises").then((fs) => fs.readFile(skillFile, "utf-8"));
    assert.equal(content, "# hand-authored");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Regression test for the "no global mode" design: a custom harness like the
// real agents-root (bare "skills"/"agents", used for ~/.agents) reaches its
// fixed location purely by being run from within that directory — the same
// mechanism as any other project, not a separate scope.
test("a custom harness with bare skills/agents paths installs relative to whatever cwd it's run from", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-custom-bare-"));
  try {
    const sourceRepo = join(root, "source");
    await mkdir(join(sourceRepo, "skills", "demo-skill"), { recursive: true });
    await writeFile(join(sourceRepo, "skills", "demo-skill", "SKILL.md"), "# demo skill");
    await git(["init", "-b", "main"], sourceRepo);
    await git(["add", "."], sourceRepo);
    await git(["commit", "-m", "initial"], sourceRepo);

    // Stand-in for "~/.agents itself": an agents.yaml living at the bare root.
    const agentsRootDir = join(root, "agents-root-stand-in");
    await mkdir(agentsRootDir, { recursive: true });
    await writeFile(
      join(agentsRootDir, "agents.yaml"),
      `dependencies:\n  - repo: file://${sourceRepo}\n    ref: main\n    agents: false\n`
    );

    const configDir = join(root, "config");
    await writeConfig(
      configDir,
      [
        "clone_method: https",
        "install_method: copy",
        "targets:",
        "  agents-root:",
        "    handler: interop",
        "    paths: { skills: skills, agents: agents }",
      ].join("\n") + "\n"
    );

    const container = bootstrapApp({
      cwd: agentsRootDir,
      env: process.env,
      configDirOverride: configDir,
      cacheDirOverride: join(root, "cache"),
    });
    await container.resolve<() => Promise<void>>("run/install")();

    const installed = join(agentsRootDir, "skills", "demo-skill", "SKILL.md");
    assert.equal(await pathExists(installed), true);
    // No "global" location was ever consulted or created.
    assert.equal(await pathExists(join(agentsRootDir, "agents")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeSourceRepo(root: string, name: string, skills: Record<string, string>): Promise<string> {
  const repo = join(root, name);
  for (const [skill, content] of Object.entries(skills)) {
    await mkdir(join(repo, "skills", skill), { recursive: true });
    await writeFile(join(repo, "skills", skill, "SKILL.md"), content);
  }
  await git(["init", "-b", "main"], repo);
  await git(["add", "."], repo);
  await git(["commit", "-m", "initial"], repo);
  return repo;
}

function installFor(root: string, projectDir: string, command = "install") {
  return bootstrapApp({
    cwd: projectDir,
    env: process.env,
    configDirOverride: join(root, "config"),
    cacheDirOverride: join(root, "cache"),
  }).resolve<() => Promise<void>>(`run/${command}`);
}

test("run/install merges config.yaml defaults with agents.yaml, the later dependency winning a name collision", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-layers-"));
  try {
    const defaults = await makeSourceRepo(root, "defaults", { shared: "# from defaults", "only-default": "# d" });
    const project = await makeSourceRepo(root, "project-dep", { shared: "# from project" });

    await writeConfig(
      join(root, "config"),
      `targets:\n  claude: true\ndependencies:\n  - repo: file://${defaults}\n    agents: false\n`
    );
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "agents.yaml"), `dependencies:\n  - repo: file://${project}\n    agents: false\n`);

    await installFor(root, projectDir)();

    const skills = join(projectDir, ".claude", "skills");
    assert.equal(await readFile(join(skills, "shared", "SKILL.md"), "utf-8"), "# from project");
    assert.equal(await pathExists(join(skills, "only-default", "SKILL.md")), true);
    // config.yaml declared targets, so the interop fallback is not used.
    assert.equal(await pathExists(join(projectDir, ".agents", "skills")), false);

    const lock = JSON.parse(await readFile(join(projectDir, "agents-lock.json"), "utf-8"));
    assert.deepEqual(lock.skills.shared, { repo: `file://${project}`, ref: "main", commit:
      (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: project })).stdout.trim() });
    assert.equal("targets" in lock, false);
    const state = await readState(projectDir);
    assert.deepEqual(state.targets.claude.handler, "claude");
    assert.deepEqual(Object.keys(state.targets.claude.state.installs).sort(), [join(".claude", "skills", "only-default"), join(".claude", "skills", "shared")]);
    // No per-directory locks any more.
    assert.equal(await pathExists(join(skills, "agents-lock.json")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install: disabling a target in agents.yaml cleans up what it installed", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-disable-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "targets:\n  interop: true\n  claude: true\n");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    await writeFile(join(projectDir, "agents.yaml"), deps);

    const install = installFor(root, projectDir);
    await install();
    assert.equal(await pathExists(join(projectDir, ".claude", "skills", "demo")), true);

    await writeFile(join(projectDir, "agents.yaml"), `targets:\n  claude: false\n${deps}`);
    await install();
    assert.equal(await pathExists(join(projectDir, ".claude", "skills", "demo")), false);
    assert.equal(await pathExists(join(projectDir, ".agents", "skills", "demo")), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install with a legacy agents key aborts without touching the project", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-legacy-"));
  try {
    await writeConfig(join(root, "config"), "agents: [interop]\n");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "agents.yaml"), "dependencies: []\n");

    await assert.rejects(() => installFor(root, projectDir)(), /use 'targets'/);
    assert.deepEqual(await readdir(projectDir), ["agents.yaml"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install reports counts instead of item names, preserves warnings, and keeps no-op syncs quiet", async (t) => {
  const logs: string[] = [];
  const warnings: string[] = [];
  t.mock.method(console, "log", (message: string) => logs.push(message));
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  const report: SyncReport = {
    added: [".agents/skills/first", ".agents/skills/second", ".agents/agents/helper.md"],
    updated: [".agents/skills/changed"],
    removed: [".agents/skills/old", ".agents/agents/retired.md"],
    unchanged: [".agents/skills/untouched"],
    warnings: ["foreign content left untouched: .agents/skills/foreign"],
  };
  const install = () => runInstall({ targets: { interop: true } }, "/tmp/project", {
    ensureRepo: async () => { throw new Error("unused"); },
    snapshotRepo: async () => { throw new Error("unused"); },
    isDirectory: async () => true,
    discoverSkills: async () => [],
    discoverAgents: async () => [],
    filterItems: () => ({ selected: [], missing: [] }),
    manifestExists: async (path) => path.endsWith("agents.yaml"),
    loadManifest: async () => ({}),
    loadLock: async () => ({ lock: emptyLock() }),
    loadState: async () => undefined,
    saveState: async () => {},
    saveLock: async () => {},
    getHandler: () => ({ sync: async () => report }),
    runScript: async () => {},
  });

  await install();
  assert.deepEqual(logs, [
    "No dependencies defined.",
    "  targets: interop",
    "    [interop] added 3 items",
    "    [interop] updated 1 item",
    "    [interop] removed 2 items",
    "\nInstall complete",
  ]);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]?.endsWith(`[interop] ${report.warnings[0]}`));

  logs.length = 0;
  report.added = [];
  report.updated = [];
  report.removed = [];
  report.warnings = [];
  await install();
  assert.deepEqual(logs, ["No dependencies defined.", "  targets: interop", "\nInstall complete"]);
});

test("run/install aborts before syncing or saving the lock when a dependency cannot be fetched", async () => {
  let synced = false;
  let saved = false;
  await assert.rejects(
    () =>
      runInstall({ targets: { interop: true } }, "/tmp/project", {
        ensureRepo: async () => ({ success: false, path: "/tmp/cache", error: "network unavailable" }),
        snapshotRepo: async () => { throw new Error("unused"); },
        isDirectory: async () => true,
        discoverSkills: async () => [],
        discoverAgents: async () => [],
        filterItems: () => ({ selected: [], missing: [] }),
        manifestExists: async () => true,
        loadManifest: async () => ({
          dependencies: [{ repo: "owner/repo", ref: "main", skills: "*", agents: false }],
        }),
        loadLock: async () => ({ lock: emptyLock() }),
    loadState: async () => undefined,
    saveState: async () => {},
        saveLock: async () => {
          saved = true;
        },
        runScript: async () => {},
        getHandler: () => ({
          sync: async () => {
            synced = true;
            throw new Error("unreachable");
          },
        }),
      }, true),
    /Failed to cache owner\/repo: network unavailable/
  );
  assert.equal(synced, false);
  assert.equal(saved, false);
});

// Stand-in for a harness whose install isn't a file drop: it writes one
// registry file listing the requested skills, and deletes it when nothing is
// requested (the target was disabled or removed).
function registryHandler(calls: Array<{ target: string; skills: string[]; state: unknown }>): TargetHandler {
  return {
    validate(target) {
      if (typeof target.options["file"] !== "string") throw new Error("registry handler needs 'file'");
    },
    async sync(ctx) {
      calls.push({ target: ctx.targetName, skills: ctx.plan.skills.map((s) => s.name), state: structuredClone(ctx.state) });
      const report = { added: [] as string[], updated: [], removed: [] as string[], unchanged: [], warnings: [] };
      const previous = ctx.state["file"] as string | undefined;
      if (ctx.plan.skills.length === 0) {
        if (previous) {
          await rm(join(ctx.projectDir, previous), { force: true });
          delete ctx.state["file"];
          report.removed.push(previous);
        }
        return report;
      }
      const file = ctx.options["file"] as string;
      await writeFile(join(ctx.projectDir, file), ctx.plan.skills.map((s) => s.name).join("\n"));
      ctx.state["file"] = file;
      report.added.push(file);
      return report;
    },
  };
}

function installWithModule(root: string, projectDir: string, handler: TargetHandler) {
  return bootstrapApp({
    cwd: projectDir,
    env: process.env,
    configDirOverride: join(root, "config"),
    cacheDirOverride: join(root, "cache"),
    modules: new Map([["my-module", { definitions: { "handler/registry": () => handler } }]]),
  }).resolve<() => Promise<void>>("run/install");
}

async function readLock(projectDir: string) {
  return JSON.parse(await readFile(join(projectDir, "agents-lock.json"), "utf-8"));
}

async function readState(projectDir: string) {
  try {
    return JSON.parse(await readFile(join(projectDir, ".agents", "agents-config", "state.json"), "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { targets: {} };
    throw error;
  }
}

test("a module adds a handler: it gets the requested skills and its settings, owns its record, and undoes it when disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-handler-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    await writeFile(join(projectDir, "agents.yaml"), `targets:\n  my-harness:\n    handler: registry\n    file: registry.txt\n${deps}`);

    const calls: Array<{ target: string; skills: string[]; state: unknown }> = [];
    const install = installWithModule(root, projectDir, registryHandler(calls));

    await install();
    assert.equal(await readFile(join(projectDir, "registry.txt"), "utf-8"), "demo");
    assert.deepEqual((await readState(projectDir)).targets, {
      "my-harness": { handler: "registry", state: { file: "registry.txt" } },
    });
    // Only the custom target is enabled, so no built-in handler ran.
    assert.deepEqual(await readdir(join(projectDir, ".agents")), ["agents-config"]);

    await writeFile(join(projectDir, "agents.yaml"), `targets:\n  my-harness: false\n${deps}`);
    await install();
    assert.deepEqual(calls.at(-1), { target: "my-harness", skills: [], state: { file: "registry.txt" } });
    assert.equal(await pathExists(join(projectDir, "registry.txt")), false);
    assert.deepEqual((await readState(projectDir)).targets, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removing a custom handler target retains opaque state until that handler clears it", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-custom-state-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const stateful: TargetHandler = {
      async sync(ctx) {
        if (ctx.enabled) ctx.state["opaque"] = { nested: [1, 2, 3] };
        return { added: [], updated: [], removed: [], unchanged: [], warnings: [] };
      },
    };
    const install = installWithModule(root, project, stateful);
    await writeFile(join(project, "agents.yaml"), `targets:\n  custom:\n    handler: registry\n    file: registry.txt\n${deps}`);
    await install();
    await writeFile(join(project, "agents.yaml"), `targets: {}\n${deps}`);
    await install();
    assert.deepEqual((await readState(project)).targets.custom.state, { opaque: { nested: [1, 2, 3] } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("handler switch retains an empty custom state when cleanup is blocked and retries next run", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-custom-blocked-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    let blockCleanup = true;
    let cleanupCalls = 0;
    const custom: TargetHandler = {
      async sync(ctx) {
        if (ctx.enabled) ctx.state["opaque"] = "owned";
        else {
          cleanupCalls++;
          delete ctx.state["opaque"];
        }
        return {
          added: [], updated: [], removed: [], unchanged: [], warnings: [],
          ...(!ctx.enabled && blockCleanup ? { cleanupBlocked: "external cleanup must be retried" } : {}),
        };
      },
    };
    const install = installWithModule(root, project, custom);
    await writeFile(join(project, "agents.yaml"), `targets:\n  mine:\n    handler: registry\n    file: reg.txt\n${deps}`);
    await install();
    await writeFile(join(project, "agents.yaml"), `targets:\n  mine:\n    handler: claude\n${deps}`);
    await assert.rejects(install(), /external cleanup must be retried/);
    assert.deepEqual((await readState(project)).targets.mine, { handler: "registry", state: {} });
    assert.equal(await pathExists(join(project, ".claude", "skills", "demo")), false);

    blockCleanup = false;
    await install();
    assert.equal(cleanupCalls, 2);
    assert.deepEqual((await readState(project)).targets.mine.handler, "claude");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install: renaming a target or switching its handler undoes the old install with the handler that made it", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-switch-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const calls: Array<{ target: string; skills: string[]; state: unknown }> = [];
    const install = installWithModule(root, projectDir, registryHandler(calls));

    // A custom target reusing the claude handler with its own paths.
    await writeFile(join(projectDir, "agents.yaml"), `targets:\n  mine:\n    handler: claude\n    paths: { skills: s }\n${deps}`);
    await install();
    assert.equal(await pathExists(join(projectDir, "s", "demo", "SKILL.md")), true);

    // Renamed: "mine" is gone from config, so the claude handler removes its install.
    await writeFile(join(projectDir, "agents.yaml"), `targets:\n  ours:\n    handler: claude\n    paths: { skills: t }\n${deps}`);
    await install();
    assert.equal(await pathExists(join(projectDir, "s", "demo")), false);
    assert.equal(await pathExists(join(projectDir, "t", "demo", "SKILL.md")), true);

    // Same target, different handler: claude's install is undone first.
    await writeFile(join(projectDir, "agents.yaml"), `targets:\n  ours:\n    handler: registry\n    file: reg.txt\n${deps}`);
    await install();
    assert.equal(await pathExists(join(projectDir, "t", "demo")), false);
    assert.equal(await readFile(join(projectDir, "reg.txt"), "utf-8"), "demo");
    assert.deepEqual((await readState(projectDir)).targets, { ours: { handler: "registry", state: { file: "reg.txt" } } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("handler switch retains pending ignore cleanup and retries before installing the new handler", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-switch-pending-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project);
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const calls: Array<{ target: string; skills: string[]; state: unknown }> = [];
    const install = installWithModule(root, project, registryHandler(calls));
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  ours:\n    handler: claude\n    paths: { skills: t }\n${deps}`);
    await install();
    const ignore = join(project, "t", ".gitignore");
    const saved = join(project, "saved-ignore");
    await rename(ignore, saved);
    await symlink(saved, ignore);
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  ours:\n    handler: registry\n    file: reg.txt\n${deps}`);
    await assert.rejects(install(), /cannot switch handlers: .gitignore cleanup is pending/);
    const lock = await readState(project);
    assert.equal(lock.targets.ours.handler, "claude");
    assert.deepEqual(lock.targets.ours.state.ignorePending, ["t"]);
    assert.equal(await pathExists(join(project, "reg.txt")), false);
    await rm(ignore);
    await rename(saved, ignore);
    await install();
    assert.equal(await readFile(ignore, "utf8"), "");
    assert.equal(await readFile(join(project, "reg.txt"), "utf8"), "demo");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("handler switch retains modified built-in installs and their ignore rules until resolved", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-switch-modified-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project);
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const install = installWithModule(root, project, registryHandler([]));
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  ours:\n    handler: claude\n    paths: { skills: t }\n${deps}`);
    await install();
    const item = join(project, "t", "demo");
    const ignore = join(project, "t", ".gitignore");
    await writeFile(join(item, "SKILL.md"), "modified");
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  ours:\n    handler: registry\n    file: reg.txt\n${deps}`);
    await assert.rejects(install(), /cannot switch handlers: modified installs remain owned/);
    const lock = await readState(project);
    assert.equal(lock.targets.ours.handler, "claude");
    assert.ok(lock.targets.ours.state.installs["t/demo"]);
    assert.match(await readFile(ignore, "utf8"), /\/demo\n/);
    assert.equal(await readFile(join(item, "SKILL.md"), "utf8"), "modified");
    assert.equal(await pathExists(join(project, "reg.txt")), false);
    await rm(item, { recursive: true });
    await install();
    assert.equal(await readFile(ignore, "utf8"), "");
    assert.equal(await readFile(join(project, "reg.txt"), "utf8"), "demo");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ignore management can be enabled for existing installs, disabled through pruning, then re-enabled to clean recorded directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-ignore-opt-in-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project);
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const install = installFor(root, project);
    await writeFile(join(project, "agents.yaml"), `targets:\n  claude: true\n${deps}`);
    await install();
    const ignore = join(project, ".claude", "skills", ".gitignore");
    assert.equal(await pathExists(ignore), false);

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  claude: true\n${deps}`);
    await install();
    assert.match(await readFile(ignore, "utf8"), /\/demo\n/);
    assert.deepEqual((await readState(project)).targets.claude.state.managedIgnoreDirs, [".claude/skills"]);

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: false\ntargets:\n  claude: true\n${deps}`);
    await install();
    assert.equal(await readFile(ignore, "utf8").then((text) => text.includes("/demo")), true);
    assert.deepEqual((await readState(project)).targets.claude.state.managedIgnoreDirs, [".claude/skills"]);

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  claude: true\n${deps}`);
    await install();
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets: {}\n${deps}`);
    await install();
    assert.equal(await readFile(ignore, "utf8"), "");
    assert.deepEqual((await readState(project)).targets, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("disabled management preserves old and new destination bookkeeping through prune and cleans both when re-enabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-ignore-move-disabled-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project);
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const install = installFor(root, project);
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  claude:\n    paths: { skills: old/skills }\n${deps}`);
    await install();
    const oldIgnore = join(project, "old", "skills", ".gitignore");
    const newIgnore = join(project, "new", "skills", ".gitignore");

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: false\ntargets:\n  claude:\n    paths: { skills: new/skills }\n${deps}`);
    await install();
    assert.match(await readFile(oldIgnore, "utf8"), /\/demo\n/);
    assert.equal(await pathExists(join(project, "old", "skills", "demo")), false);
    assert.equal(await pathExists(newIgnore), false);
    assert.deepEqual((await readState(project)).targets.claude.state.managedIgnoreDirs, ["old/skills"]);

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  claude:\n    paths: { skills: new/skills }\n${deps}`);
    await install();
    assert.equal(await readFile(oldIgnore, "utf8"), "");
    assert.match(await readFile(newIgnore, "utf8"), /\/demo\n/);
    assert.deepEqual((await readState(project)).targets.claude.state.managedIgnoreDirs, ["new/skills"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removed target keeps ignore bookkeeping while disabled and cleans it when management is re-enabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-ignore-target-remove-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project);
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const install = installFor(root, project);
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  claude: true\n${deps}`);
    await install();
    const ignore = join(project, ".claude", "skills", ".gitignore");

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: false\ntargets: {}\n${deps}`);
    await install();
    assert.match(await readFile(ignore, "utf8"), /\/demo\n/);
    assert.deepEqual((await readState(project)).targets.claude.state.managedIgnoreDirs, [".claude/skills"]);

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets: {}\n${deps}`);
    await install();
    assert.equal(await readFile(ignore, "utf8"), "");
    assert.deepEqual((await readState(project)).targets, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("switching handlers cannot discard managed ignore blocks while management is disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-ignore-switch-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "");
    const project = join(root, "project");
    await mkdir(project);
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    const install = installWithModule(root, project, registryHandler([]));
    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  ours:\n    handler: claude\n    paths: { skills: t }\n${deps}`);
    await install();
    const ignore = join(project, "t", ".gitignore");

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: false\ntargets:\n  ours:\n    handler: registry\n    file: reg.txt\n${deps}`);
    await assert.rejects(install(), /enable manage_gitignore/);
    assert.match(await readFile(ignore, "utf8"), /\/demo\n/);
    assert.equal(await pathExists(join(project, "reg.txt")), false);

    await writeFile(join(project, "agents.yaml"), `manage_gitignore: true\ntargets:\n  ours:\n    handler: registry\n    file: reg.txt\n${deps}`);
    await install();
    assert.equal(await readFile(ignore, "utf8"), "");
    assert.equal(await readFile(join(project, "reg.txt"), "utf8"), "demo");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install aborts before changing anything when a target has no handler or its handler rejects its settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-bad-handler-"));
  try {
    await writeConfig(join(root, "config"), "");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });

    await writeFile(join(projectDir, "agents.yaml"), "targets:\n  bogus: true\n");
    await assert.rejects(() => installFor(root, projectDir)(), /Unknown target 'bogus': there is no 'bogus' handler/);

    await writeFile(join(projectDir, "agents.yaml"), "targets:\n  x:\n    handler: nope\n");
    await assert.rejects(() => installFor(root, projectDir)(), /Target 'x': there is no 'nope' handler/);

    await writeFile(join(projectDir, "agents.yaml"), "targets:\n  claude:\n    paths: { skills: 3 }\n");
    await assert.rejects(() => installFor(root, projectDir)(), /Target 'claude': paths\.skills must be a non-empty string/);

    assert.deepEqual(await readdir(projectDir), ["agents.yaml"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install refuses to forget a target's install when the handler that made it is no longer available", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-gone-handler-"));
  try {
    await writeConfig(join(root, "config"), "");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "agents.yaml"), "targets: {}\ndependencies: []\n");
    const state = {
      version: 1,
      targets: { "my-harness": { handler: "registry", state: { file: "registry.txt" } } },
    };
    await mkdir(join(projectDir, ".agents", "agents-config"), { recursive: true });
    await writeFile(join(projectDir, ".agents", "agents-config", "state.json"), JSON.stringify(state));

    await assert.rejects(() => installFor(root, projectDir)(), /Target 'my-harness' was installed by the 'registry' handler/);
    assert.deepEqual(await readState(projectDir), state);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install stops before changing anything when no layer declares targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-no-targets-"));
  try {
    await writeConfig(join(root, "config"), "clone_method: https\n");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "agents.yaml"), "dependencies: []\n");

    await assert.rejects(() => installFor(root, projectDir)(), /No targets declared[\s\S]*interop: true/);
    assert.deepEqual(await readdir(projectDir), ["agents.yaml"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run/install runs targets in config order, and an inherited target can be switched off per project", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-order-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "targets:\n  interop: true\n  claude-interop: true\n");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    await writeFile(join(projectDir, "agents.yaml"), deps);

    await installFor(root, projectDir)();
    // interop ran first, so claude-interop found demo in .agents/skills and linked it.
    const link = join(projectDir, ".claude", "skills", "demo");
    assert.equal((await lstat(link)).isSymbolicLink(), true);
    assert.equal(await readlink(link), join("..", "..", ".agents", "skills", "demo"));

    // Like ~/.agents: a project that doesn't want the machine-wide targets.
    await writeFile(join(projectDir, "agents.yaml"), `targets:\n  interop: false\n  claude-interop: false\n${deps}`);
    await installFor(root, projectDir)();
    assert.equal(await pathExists(join(projectDir, ".agents", "skills", "demo")), false);
    assert.equal(await pathExists(link), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("path dependencies", () => {
  /** A non-Git project that is its own skill package. */
  async function packageProject(root: string): Promise<string> {
    const projectDir = join(root, "project");
    await mkdir(join(projectDir, "skills", "own"), { recursive: true });
    await writeFile(join(projectDir, "skills", "own", "SKILL.md"), "# v1");
    await mkdir(join(projectDir, "agents"), { recursive: true });
    await writeFile(join(projectDir, "agents", "helper.md"), "# helper v1");
    return projectDir;
  }

  test("path: . installs the project's own skills live, as relative links, and records the path", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-config-path-live-"));
    try {
      const projectDir = await packageProject(root);
      await writeConfig(join(root, "config"), "targets:\n  interop: true\n  claude-interop: true\n");
      await writeFile(join(projectDir, "agents.yaml"), "dependencies:\n  - path: .\n");

      await installFor(root, projectDir)();

      const installed = join(projectDir, ".agents", "skills", "own");
      assert.equal(await readlink(installed), join("..", "..", "skills", "own"));
      assert.equal(await readlink(join(projectDir, ".claude", "skills", "own")), join("..", "..", ".agents", "skills", "own"));
      assert.equal(await readlink(join(projectDir, ".agents", "agents", "helper.md")), join("..", "..", "agents", "helper.md"));

      // Live: an edit shows up without reinstalling.
      await writeFile(join(projectDir, "skills", "own", "SKILL.md"), "# edited");
      assert.equal(await readFile(join(projectDir, ".claude", "skills", "own", "SKILL.md"), "utf-8"), "# edited");
      assert.deepEqual((await readLock(projectDir)).skills.own, { path: "." });

      await writeFile(join(projectDir, "agents.yaml"), "dependencies: []\n");
      await installFor(root, projectDir, "update")();
      assert.equal(await pathExists(installed), false);
      assert.equal(await pathExists(join(projectDir, "skills", "own", "SKILL.md")), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a path ref is rejected before install without pruning existing installs or changing the lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-config-path-ref-"));
    try {
      const projectDir = await packageProject(root);
      await writeConfig(join(root, "config"), "targets:\n  interop: true\n");
      await writeFile(join(projectDir, "agents.yaml"), "dependencies:\n  - path: .\n");
      await installFor(root, projectDir)();
      const installed = join(projectDir, ".agents", "skills", "own");
      const lock = await readFile(join(projectDir, "agents-lock.json"), "utf-8");
      for (const ref of ["v1", '""', "null"]) {
        await writeFile(join(projectDir, "agents.yaml"), `targets:\n  interop: false\ndependencies:\n  - path: .\n    ref: ${ref}\n`);
        await assert.rejects(() => installFor(root, projectDir)(), /'ref' is not supported for path dependencies/);
        assert.equal(await readFile(join(installed, "SKILL.md"), "utf-8"), "# v1");
        assert.equal((await lstat(installed)).isSymbolicLink(), true);
        assert.equal(await readFile(join(projectDir, "agents-lock.json"), "utf-8"), lock);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a path dependency can be copied instead of linked, and a missing folder aborts before any change", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-config-path-copy-"));
    try {
      const projectDir = await packageProject(root);
      await writeConfig(join(root, "config"), "targets:\n  interop: true\n");
      await writeFile(join(projectDir, "agents.yaml"), "dependencies:\n  - path: .\n    install_method: copy\n");
      await installFor(root, projectDir)();
      assert.equal((await lstat(join(projectDir, ".agents", "skills", "own"))).isSymbolicLink(), false);
      await writeFile(join(projectDir, "skills", "own", "SKILL.md"), "# edited");
      assert.equal(await readFile(join(projectDir, ".agents", "skills", "own", "SKILL.md"), "utf-8"), "# v1");
      await installFor(root, projectDir)();
      assert.equal(await readFile(join(projectDir, ".agents", "skills", "own", "SKILL.md"), "utf-8"), "# edited");

      await writeFile(join(projectDir, "agents.yaml"), "dependencies:\n  - path: missing\n");
      await assert.rejects(() => installFor(root, projectDir, "update")(), /path:missing: .*missing is not a directory/);
      assert.equal(await pathExists(join(projectDir, ".agents", "skills", "own")), true, "nothing was pruned");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the CLI installs live paths without Git, but rejects repo fetches before pruning", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-config-path-no-git-"));
    try {
      const projectDir = await packageProject(root);
      const configDir = join(root, "config");
      const cacheDir = join(root, "cache");
      await writeConfig(configDir, "targets:\n  interop: true\n");
      const cli = (command: string) => execFileAsync(process.execPath, [
        "--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./index.ts", import.meta.url)),
        "--config", configDir, "--cache-dir", cacheDir, command,
      ], { cwd: projectDir, env: { ...process.env, PATH: "" } });

      for (const method of ["link", "copy"]) {
        await writeFile(join(projectDir, "agents.yaml"), `dependencies:\n  - path: .\n    install_method: ${method}\n`);
        await cli("update");
        await cli("install");
        assert.equal((await lstat(join(projectDir, ".agents", "skills", "own"))).isSymbolicLink(), method === "link");
      }
      assert.match((await cli("list")).stdout, /path:\. \(live, from agents.yaml\)/);
      await cli("config");
      assert.equal(await pathExists(cacheDir), false, "live paths never populate the repo cache");

      const lock = await readFile(join(projectDir, "agents-lock.json"), "utf-8");
      await writeFile(join(projectDir, "agents.yaml"), "dependencies:\n  - repo: file:///unused\n");
      await assert.rejects(() => cli("update"), /git is not installed or not in PATH/);
      assert.equal(await readFile(join(projectDir, ".agents", "skills", "own", "SKILL.md"), "utf-8"), "# v1");
      assert.equal(await readFile(join(projectDir, "agents-lock.json"), "utf-8"), lock);
      assert.equal(await pathExists(cacheDir), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("install state lives in a self-ignoring state_dir, kept out of the lock and removed once empty", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-state-dir-"));
  const warn = console.warn;
  const warnings: string[] = [];
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "targets:\n  interop: true\n");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    const deps = `dependencies:\n  - repo: file://${source}\n    agents: false\n`;
    await writeFile(join(projectDir, "agents.yaml"), deps);
    await installFor(root, projectDir)();
    const defaultState = join(projectDir, ".agents", "agents-config");
    assert.equal(await readFile(join(defaultState, ".gitignore"), "utf-8"), "*\n");
    assert.equal("targets" in (await readLock(projectDir)), false);

    // Another location: what was recorded at the default is not read, and that is reported.
    console.warn = (message: string) => { warnings.push(message); };
    await writeFile(join(projectDir, "agents.yaml"), `state_dir: state\n${deps}`);
    await installFor(root, projectDir)();
    assert.ok(warnings.some((w) => w.includes("state_dir is state")), warnings.join("\n"));
    // The existing install is foreign there, so it is left alone and nothing is owned.
    assert.equal(await pathExists(join(projectDir, "state")), false);
    assert.equal(await readFile(join(projectDir, ".agents", "skills", "demo", "SKILL.md"), "utf-8"), "# demo");

    // Moved by hand, it owns the install again, and removing everything removes the directory.
    await rename(defaultState, join(projectDir, "state"));
    await writeFile(join(projectDir, "agents.yaml"), "state_dir: state\ndependencies: []\n");
    await installFor(root, projectDir, "update")();
    assert.equal(await pathExists(join(projectDir, ".agents", "skills", "demo")), false);
    assert.equal(await pathExists(join(projectDir, "state")), false);
  } finally {
    console.warn = warn;
    await rm(root, { recursive: true, force: true });
  }
});

test("a version 2 lock's install state seeds the state file only when this machine has none", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-config-run-legacy-state-"));
  try {
    const source = await makeSourceRepo(root, "source", { demo: "# demo" });
    await writeConfig(join(root, "config"), "targets:\n  interop: true\n");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "agents.yaml"), `dependencies:\n  - repo: file://${source}\n    agents: false\n`);
    await installFor(root, projectDir)();
    const mine = await readState(projectDir);

    // A committed version 2 lock carrying another machine's targets.
    const other = { "claude-interop": { handler: "claude-interop", state: { installs: {} } } };
    await writeFile(join(projectDir, "agents-lock.json"),
      JSON.stringify({ ...(await readLock(projectDir)), version: 2, targets: other }));
    await installFor(root, projectDir)();
    assert.deepEqual(await readState(projectDir), mine);
    assert.equal((await readLock(projectDir)).version, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
