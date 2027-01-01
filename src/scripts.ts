/**
 * Root lifecycle scripts: commands the machine's config.yaml or the project's
 * agents.yaml declares (see layer.ts), run after a successful sync. A
 * dependency's own manifest is never read, so dependencies cannot add any.
 */
import { spawn } from "node:child_process";
import type { ScriptSetting } from "./layer.ts";
import type { Container, Provider } from "./di/index.ts";

/** Runs one command with the project as its working directory; rejects, naming the script, unless it exits 0. */
export type RunScriptFn = (name: string, command: readonly string[], cwd: string) => Promise<void>;

/** The scripts that are not disabled, in the order they run. */
export function enabledScripts(scripts: readonly ScriptSetting[]): Array<{ name: string; command: string[] }> {
  return scripts.flatMap(({ name, command }) => (command === false ? [] : [{ name, command }]));
}

function runScript(name: string, command: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const [program, ...args] = command as [string, ...string[]];
  const shown = JSON.stringify(command);
  const note = "The install itself completed and was not rolled back.";
  return new Promise((resolve, reject) => {
    const notStarted = (error: Error) =>
      reject(new Error(`post-install script '${name}' could not start: ${error.message} (${shown}). ${note}`));
    let child;
    try {
      child = spawn(program, args, { cwd, env, stdio: "inherit" });
    } catch (error) {
      // Only some start failures arrive as an event; others, like ENOTDIR, throw.
      return notStarted(error as Error);
    }
    child.on("error", notStarted);
    child.on("close", (status, signal) => {
      if (status === 0) return resolve();
      const how = signal !== null ? `signal ${signal}` : `exit status ${status}`;
      reject(new Error(`post-install script '${name}' failed with ${how} (${shown}). ${note}`));
    });
  });
}

export function scriptsProvider(): Provider {
  return {
    definitions: {
      "scripts/run": (c: Container): RunScriptFn => {
        const env = c.resolve<NodeJS.ProcessEnv>("platform/env");
        return (name, command, cwd) => runScript(name, command, cwd, env);
      },
    },
  };
}
