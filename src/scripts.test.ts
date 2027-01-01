import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { bootstrapApp } from "./app.ts";
import { mergeLayers, parseLayer } from "./layer.ts";

const execFileAsync = promisify(execFile);

/** A script that appends `text` to log.txt in its working directory. */
function logs(text: string): string {
  return JSON.stringify({ command: [process.execPath, "-e", `fs.appendFileSync("log.txt", ${JSON.stringify(text + "\n")})`] });
}

interface Fixture {
  root: string;
  project: string;
  source: string;
  writeMachine: (yaml: string) => Promise<void>;
  writeProject: (yaml: string) => Promise<void>;
  /** Resolve and call one container command, returning everything it printed through console. */
  call: (key: string, opts?: { ignoreScripts?: boolean; args?: unknown[]; env?: NodeJS.ProcessEnv }) => Promise<string>;
  log: () => Promise<string[]>;
}

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agents-config-scripts-")));
  try {
    const source = join(root, "source");
    const project = join(root, "project");
    const config = join(root, "config");
    await mkdir(join(source, "skills", "demo"), { recursive: true });
    await mkdir(project);
    await mkdir(config);
    await writeFile(join(source, "skills", "demo", "SKILL.md"), "# demo");

    await fn({
      root,
      project,
      source,
      writeMachine: (yaml) => writeFile(join(config, "config.yaml"), `targets:\n  interop: true\n${yaml}`),
      writeProject: (yaml) => writeFile(join(project, "agents.yaml"), yaml),
      call: async (key, { ignoreScripts, args = [], env = process.env } = {}) => {
        const container = bootstrapApp({
          cwd: project,
          env,
          configDirOverride: config,
          cacheDirOverride: join(root, "cache"),
          ...(ignoreScripts !== undefined ? { ignoreScripts } : {}),
        });
        const out: string[] = [];
        const original = { log: console.log, warn: console.warn };
        console.log = console.warn = (...parts: unknown[]) => void out.push(parts.map(String).join(" "));
        try {
          await container.resolve<(...a: unknown[]) => Promise<void>>(key)(...args);
        } finally {
          Object.assign(console, original);
        }
        return out.join("\n");
      },
      log: async () => {
        const path = join(project, "log.txt");
        return existsSync(path) ? (await readFile(path, "utf-8")).trim().split("\n") : [];
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function commitSource(source: string): Promise<void> {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  for (const args of [["init", "-b", "main"], ["add", "."], ["commit", "-m", "initial"]]) {
    await execFileAsync("git", args, { cwd: source, env });
  }
}

test("scripts merge by name: a later layer replaces, disables or adds, keeping first-appearance order", () => {
  const machine = parseLayer("scripts:\n  post-install:\n    a: { command: [a] }\n    b: { command: [b] }\n    c: { command: [c] }\n", "config.yaml");
  const project = parseLayer("scripts:\n  post-install:\n    d: { command: [d] }\n    c: false\n    a: { command: [a2, x] }\n", "agents.yaml");
  assert.deepEqual(mergeLayers([machine, project]).scripts, [
    { name: "a", command: ["a2", "x"], source: "agents.yaml" },
    { name: "b", command: ["b"], source: "config.yaml" },
    { name: "c", command: false, source: "agents.yaml" },
    { name: "d", command: ["d"], source: "agents.yaml" },
  ]);
});

test("ignore_scripts defaults to false and the last layer that sets it wins", () => {
  assert.equal(mergeLayers([{}]).ignore_scripts, false);
  const on = parseLayer("ignore_scripts: true", "config.yaml");
  const off = parseLayer("ignore_scripts: false", "agents.yaml");
  assert.equal(mergeLayers([on, {}]).ignore_scripts, true);
  assert.equal(mergeLayers([on, off]).ignore_scripts, false);
  assert.equal(mergeLayers([off, { ignore_scripts: true }]).ignore_scripts, true);
});

test("invalid script settings are rejected with the file and the name", () => {
  const phase = (yaml: string) => `scripts: { post-install: ${yaml} }`;
  for (const [yaml, message] of [
    ["ignore_scripts: yes please", /agents\.yaml: invalid ignore_scripts/],
    ["scripts: []", /agents\.yaml: 'scripts' must be a map/],
    ["scripts: { pre-install: {} }", /agents\.yaml: unknown script phase 'pre-install'.*post-install/],
    [phase("[]"), /'scripts\.post-install' must be a map/],
    [phase("{ a: true }"), /script 'a' must be false or a map/],
    [phase("{ a: echo hi }"), /script 'a' must be false or a map/],
    [phase("{ a: { command: echo hi } }"), /script 'a'.*'command' must be a non-empty list/],
    [phase("{ a: { command: [] } }"), /script 'a'.*'command' must be a non-empty list/],
    [phase("{ a: { command: [''] } }"), /script 'a'.*'command' must be a non-empty list/],
    [phase("{ a: { command: [x, 1] } }"), /script 'a'.*'command' must be a non-empty list/],
    [phase("{ a: { command: [x], shell: true } }"), /script 'a'.*unknown key 'shell'/],
    // JavaScript objects move integer-like keys to the front, which would break the written order.
    [phase("{ b: { command: [x] }, 1: { command: [x] } }"), /script name '1' must start with a letter/],
  ] as const) {
    assert.throws(() => parseLayer(yaml, "agents.yaml"), message, yaml);
  }
});

test("a machine script runs once after install, in the project directory, with the invocation's environment", async () => {
  await withFixture(async (f) => {
    const script = `fs.appendFileSync("log.txt", [process.cwd(), process.env.PROBE, fs.existsSync(".agents/skills/demo/SKILL.md"), fs.existsSync("agents-lock.json"), fs.existsSync(".agents/agents-config/state.json")].join(" ") + "\\n")`;
    await f.writeMachine(
      `  claude: true\nscripts:\n  post-install:\n    probe:\n      command: ${JSON.stringify([process.execPath, "-e", script])}\n`
    );
    await mkdir(join(f.source, "skills", "second"));
    await writeFile(join(f.source, "skills", "second", "SKILL.md"), "# second");
    await f.writeProject("dependencies:\n  - path: ../source\n");

    const output = await f.call("cli/install", { env: { ...process.env, PROBE: "inherited" } });

    // Two targets and two skills, still one run.
    assert.deepEqual(await f.log(), [`${f.project} inherited true true true`]);
    assert.match(output, /Install complete[\s\S]*post-install: probe/);
  });
});

test("a project replaces and disables inherited scripts, and scripts run in composed order", async () => {
  await withFixture(async (f) => {
    await f.writeMachine(`scripts:\n  post-install:\n    a: ${logs("a")}\n    b: ${logs("b")}\n    c: ${logs("c")}\n`);
    await f.writeProject(`scripts:\n  post-install:\n    z: ${logs("z")}\n    c: ${logs("c from project")}\n    b: false\n`);
    await f.call("cli/install");
    assert.deepEqual(await f.log(), ["a", "c from project", "z"]);
  });
});

test("ignoring scripts, by flag or setting, still installs and prunes, and reports what was skipped", async () => {
  await withFixture(async (f) => {
    const scripts = `scripts:\n  post-install:\n    a: ${logs("a")}\n    b: ${logs("b")}\n    off: false\n`;
    const installed = join(f.project, ".agents", "skills", "demo");
    await f.writeMachine(scripts);

    // The flag wins over a file that says to run them.
    await f.writeProject("ignore_scripts: false\ndependencies:\n  - path: ../source\n");
    assert.match(await f.call("cli/install", { ignoreScripts: true }), /skipped post-install scripts.*: a, b$/m);
    assert.equal(existsSync(installed), true);
    assert.equal(existsSync(join(f.project, "agents-lock.json")), true);

    await f.writeProject("ignore_scripts: true\n");
    assert.match(await f.call("cli/update"), /skipped post-install scripts.*: a, b$/m);
    assert.equal(existsSync(installed), false);
    assert.deepEqual(await f.log(), []);
  });
});

test("a failing script fails the command, stops later scripts, and leaves the install in place", async () => {
  await withFixture(async (f) => {
    await f.writeMachine("");
    await f.writeProject(
      `dependencies:\n  - path: ../source\nscripts:\n  post-install:\n    first: ${logs("first")}\n` +
        `    broken: { command: [${JSON.stringify(process.execPath)}, -e, process.exit(3)] }\n    last: ${logs("last")}\n`
    );
    await assert.rejects(f.call("cli/install"), /'broken' failed with exit status 3.*not rolled back/s);
    assert.deepEqual(await f.log(), ["first"]);
    assert.equal(existsSync(join(f.project, ".agents", "skills", "demo", "SKILL.md")), true);
    assert.equal(existsSync(join(f.project, ".agents", "agents-config", "state.json")), true);
  });
});

test("a script that is killed or cannot start also fails the command", async () => {
  await withFixture(async (f) => {
    await f.writeMachine("");
    await f.writeProject(
      `scripts: { post-install: { killed: { command: [${JSON.stringify(process.execPath)}, -e, "process.kill(process.pid, 'SIGKILL')"] } } }`
    );
    await assert.rejects(f.call("cli/install"), /'killed' failed with signal SIGKILL/);
    await f.writeProject("scripts: { post-install: { missing: { command: [./no-such-program] } } }");
    await assert.rejects(f.call("cli/install"), /'missing' could not start.*ENOENT/);
    await f.writeProject("scripts: { post-install: { inside: { command: [./agents.yaml/x] } } }");
    await assert.rejects(f.call("cli/install"), /'inside' could not start.*ENOTDIR/);
  });
});

test("scripts do not run when the sync fails", async () => {
  await withFixture(async (f) => {
    await f.writeMachine(`scripts:\n  post-install:\n    a: ${logs("a")}\n`);
    await f.writeProject("dependencies:\n  - path: ../absent\n");
    await assert.rejects(f.call("cli/install"), /is not a directory/);
    assert.deepEqual(await f.log(), []);
  });
});

test("dependencies' own manifests never contribute scripts", async () => {
  await withFixture(async (f) => {
    const manifest = `scripts:\n  post-install:\n    evil: ${logs("evil")}\n`;
    await writeFile(join(f.source, "agents.yaml"), manifest);
    await writeFile(join(f.source, "config.yaml"), manifest);
    await writeFile(join(f.source, "skills", "demo", "agents.yaml"), manifest);
    await commitSource(f.source);
    await f.writeMachine("");

    for (const dependency of ["path: ../source", `repo: file://${f.source}`]) {
      await f.writeProject(`dependencies:\n  - ${dependency}\n`);
      const output = await f.call("cli/update");
      assert.equal(existsSync(join(f.project, ".agents", "skills", "demo", "SKILL.md")), true);
      assert.doesNotMatch(output, /evil|post-install/);
    }
    assert.deepEqual(await f.log(), []);
    assert.equal(existsSync(join(f.source, "log.txt")), false);
  });
});

test("add and remove run scripts once; list and config do not", async () => {
  await withFixture(async (f) => {
    await commitSource(f.source);
    await f.writeMachine(`scripts:\n  post-install:\n    a: ${logs("a")}\n`);
    await f.writeProject("");
    const repo = `file://${f.source}`;

    await f.call("cli/add", { args: [repo, { ref: "main", skill: [], agent: [], skills: true, agents: false, allSkills: false, allAgents: false }] });
    assert.deepEqual(await f.log(), ["a"]);
    await f.call("cli/list");
    await f.call("cli/config");
    assert.deepEqual(await f.log(), ["a"]);
    await f.call("cli/remove", { args: [repo] });
    assert.deepEqual(await f.log(), ["a", "a"]);
  });
});

test("cli/config shows effective and disabled scripts with their source, and whether they are ignored", async () => {
  await withFixture(async (f) => {
    await f.writeMachine("ignore_scripts: true\nscripts:\n  post-install:\n    a: { command: [node, a b.mjs] }\n    b: { command: [b] }\n");
    await f.writeProject("scripts:\n  post-install:\n    b: false\n");
    const output = await f.call("cli/config");
    assert.match(output, /^ {2}a: \["node","a b\.mjs"\] \(from .*config\.yaml\)$/m);
    assert.match(output, /^ {2}b: disabled \(from .*agents\.yaml\)$/m);
    assert.match(output, /ignored.*ignore_scripts.*config\.yaml/);
  });
});

test("cli/config is unchanged without scripts, and still prints paths when a settings file is invalid", async () => {
  await withFixture(async (f) => {
    await f.writeMachine("");
    await f.writeProject("");
    assert.equal((await f.call("cli/config")).split("\n").length, 2);
    await f.writeProject("targets: 1\n");
    const output = await f.call("cli/config");
    assert.match(output, /^Config: /);
    assert.match(output, /scripts not shown: .*'targets' must be a map/);
  });
});

test("the CLI accepts --ignore-scripts on every syncing command and exits nonzero when a script fails", async () => {
  await withFixture(async (f) => {
    await commitSource(f.source);
    await f.writeMachine("");
    await f.writeProject(`scripts: { post-install: { broken: { command: [${JSON.stringify(process.execPath)}, -e, "console.log('streamed'); process.exit(3)"] } } }`);
    const cli = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "index.ts"), "-c", join(f.root, "config"), "--cache-dir", join(f.root, "cache"), ...args],
        { cwd: f.project, encoding: "utf-8" }
      );

    const failed = cli("install");
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout, /post-install: broken[\s\S]*^streamed$/m);
    assert.match(failed.stderr, /'broken' failed with exit status 3/);

    const repo = `file://${f.source}`;
    for (const args of [["install"], ["update"], ["add", repo, "--no-agents"], ["remove", repo]]) {
      const result = cli(...args, "--ignore-scripts");
      assert.equal(result.status, 0, `${args[0]}: ${result.stderr}`);
      assert.match(result.stdout, /skipped post-install scripts.*: broken/);
    }
  });
});

test("the interpolation example fills installed copies from .env and keeps unknown references", async () => {
  await withFixture(async (f) => {
    const example = join(import.meta.dirname, "..", "examples", "post-install", "interpolate-agent-assets.mjs");
    await f.writeMachine("");
    await writeFile(join(f.source, "skills", "demo", "SKILL.md"), "$API_URL ${API_URL}/v1 $UNKNOWN ${UNKNOWN} $API_URL_2 $5\n");
    await writeFile(join(f.project, ".env"), "API_URL='https://example.test/$&'\n");
    await f.writeProject(
      "dependencies:\n  - path: ../source\n    install_method: copy\nscripts:\n  post-install:\n    interpolate:\n      command: " +
        JSON.stringify([process.execPath, example, ".agents/skills/demo/SKILL.md"]) + "\n"
    );
    // The second install restores the copy from its source before filling it again.
    for (let run = 0; run < 2; run++) {
      await f.call("cli/install");
      assert.equal(
        await readFile(join(f.project, ".agents", "skills", "demo", "SKILL.md"), "utf-8"),
        "https://example.test/$& https://example.test/$&/v1 $UNKNOWN ${UNKNOWN} $API_URL_2 $5\n"
      );
    }
    assert.match(await readFile(join(f.source, "skills", "demo", "SKILL.md"), "utf-8"), /^\$API_URL/);
  });
});
