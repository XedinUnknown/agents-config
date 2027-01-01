/**
 * CLI command bodies. The host (index.ts) bridges commander's dispatch to
 * these resolved definitions (Bootstrap Pattern step 8) rather than its
 * `.action()` callbacks importing and calling application functions
 * directly.
 */
import { join } from "node:path";
import { resolveRepoUrl, deriveCacheKey, type EnsureRepoFn } from "./cache.ts";
import {
  dependencyKey,
  dependencyLabel,
  isRepoUri,
  isPathDependency,
  mergeLayers,
  pathKey,
  repoKey,
  type Dependency,
  type Layer,
  type Selection,
} from "./layer.ts";
import type { DiscoveredItem } from "./discovery.ts";
import type { Container, Provider } from "./di/index.ts";

type SaveDependenciesFn = (path: string, dependencies: readonly Dependency[]) => Promise<void>;

function describeSelection(selection: Selection): string {
  return selection === "*" ? "all" : selection === false ? "none" : selection.join(", ");
}

export interface AddCommandOptions {
  ref: string;
  skill: string[];
  agent: string[];
  skills: boolean; // commander's --no-skills sets this to false
  agents: boolean;
  allSkills: boolean;
  allAgents: boolean;
}

export function cliProvider(): Provider {
  return {
    definitions: {
      "cli/install": (c: Container) => async (): Promise<void> => {
        const runInstall = c.resolve<() => Promise<void>>("run/install");
        await runInstall();
      },
      "cli/update": (c: Container) => async (): Promise<void> => {
        await c.resolve<() => Promise<void>>("run/update")();
      },

      "cli/list": (c: Container) => async (): Promise<void> => {
        const machine = await c.resolve<Promise<Layer>>("config/loaded");
        const cwd = c.resolve<string>("platform/cwd");
        const manifestExists = c.resolve<(path: string) => Promise<boolean>>("manifest/exists");
        const loadManifest = c.resolve<(path: string) => Promise<Layer>>("manifest/load");

        const projectPath = join(cwd, "agents.yaml");
        const project = (await manifestExists(projectPath)) ? await loadManifest(projectPath) : {};
        const settings = mergeLayers([machine, project]);

        if (settings.dependencies.length === 0) {
          console.log("No dependencies configured. Add one with: agents-config add <owner/repo>");
          return;
        }

        const projectKeys = new Set((project.dependencies ?? []).map(dependencyKey));
        for (const dep of settings.dependencies) {
          const source = projectKeys.has(dependencyKey(dep)) ? "agents.yaml" : "config.yaml";
          const ref = isPathDependency(dep) ? "live" : `ref: ${dep.ref}`;
          console.log(`  ${dependencyLabel(dep)} (${ref}, from ${source})`);
          console.log(`    skills: ${describeSelection(dep.skills)}`);
          console.log(`    agents: ${describeSelection(dep.agents)}`);
        }
        console.log(
          `targets: ${settings.targetsDeclared ? settings.targets.map((t) => t.name).join(", ") || "(none enabled)" : "(none declared)"}`
        );
      },

      "cli/add":
        (c: Container) =>
        async (repo: string, options: AddCommandOptions): Promise<void> => {
          const machine = await c.resolve<Promise<Layer>>("config/loaded");
          const cwd = c.resolve<string>("platform/cwd");
          const ensureRepo = c.resolve<EnsureRepoFn>("repo/ensure");
          const discoverSkills = c.resolve<(repoPath: string) => Promise<DiscoveredItem[]>>("discovery/skills");
          const discoverAgents = c.resolve<(repoPath: string) => Promise<DiscoveredItem[]>>("discovery/agents");
          const manifestExists = c.resolve<(path: string) => Promise<boolean>>("manifest/exists");
          const loadManifest = c.resolve<(path: string) => Promise<Layer>>("manifest/load");
          const saveDependencies = c.resolve<SaveDependenciesFn>("manifest/save");
          const runUpdate = c.resolve<() => Promise<void>>("run/update");

          const targetPath = join(cwd, "agents.yaml");
          const project = (await manifestExists(targetPath)) ? await loadManifest(targetPath) : {};
          const settings = mergeLayers([machine, project]);

          if (!isRepoUri(repo)) {
            console.error(
              `✗ '${repo}' is not a repository URI or owner/repo. ` +
                "For a folder, add a 'path:' dependency to agents.yaml; for a local repository, use a file:// URI."
            );
            process.exit(1);
          }

          const url = resolveRepoUrl(repo, settings.clone_method);
          const cacheKey = deriveCacheKey(repo, options.ref);
          console.log(`fetching ${repo}...`);
          const cached = await ensureRepo(url, options.ref, cacheKey);
          if (!cached.success) {
            console.error(`✗ failed to clone ${repo}: ${cached.error ?? "unknown error"}`);
            process.exit(1);
          }

          const [discoveredSkills, discoveredAgents] = await Promise.all([
            discoverSkills(cached.path),
            discoverAgents(cached.path),
          ]);
          console.log(
            `  found ${discoveredSkills.length} skill(s): ${discoveredSkills.map((s) => s.name).join(", ") || "(none)"}`
          );
          console.log(
            `  found ${discoveredAgents.length} agent(s): ${discoveredAgents.map((a) => a.name).join(", ") || "(none)"}`
          );

          const skills: Selection =
            options.skills === false ? false : options.allSkills || options.skill.length === 0 ? "*" : options.skill;
          const agents: Selection =
            options.agents === false ? false : options.allAgents || options.agent.length === 0 ? "*" : options.agent;

          const dep: Dependency = { repo, ref: options.ref, skills, agents };

          const dependencies = [...(project.dependencies ?? [])];
          const idx = dependencies.findIndex((d) => dependencyKey(d) === dependencyKey(dep));
          const verb = idx === -1 ? "added" : "updated";
          if (idx === -1) dependencies.push(dep);
          else dependencies[idx] = dep;

          await saveDependencies(targetPath, dependencies);
          console.log(`✓ ${verb} ${repo} in agents.yaml`);

          await runUpdate();
        },

      "cli/remove":
        (c: Container) =>
        async (repoOrPath: string): Promise<void> => {
          const machine = await c.resolve<Promise<Layer>>("config/loaded");
          const cwd = c.resolve<string>("platform/cwd");
          const manifestExists = c.resolve<(path: string) => Promise<boolean>>("manifest/exists");
          const loadManifest = c.resolve<(path: string) => Promise<Layer>>("manifest/load");
          const saveDependencies = c.resolve<SaveDependenciesFn>("manifest/save");
          const runUpdate = c.resolve<() => Promise<void>>("run/update");

          const targetPath = join(cwd, "agents.yaml");

          if (!(await manifestExists(targetPath))) {
            console.error("✗ no agents.yaml found in current directory");
            process.exit(1);
          }

          // The argument names either a repo or a path dependency.
          const matches = (d: Dependency) => [repoKey(repoOrPath), pathKey(repoOrPath)].includes(dependencyKey(d));
          const dependencies = [...((await loadManifest(targetPath)).dependencies ?? [])];
          const idx = dependencies.findIndex(matches);
          if (idx === -1) {
            const inMachine = (machine.dependencies ?? []).some(matches);
            console.error(
              inMachine
                ? `✗ ${repoOrPath} is declared in config.yaml, not agents.yaml — remove it there`
                : `✗ ${repoOrPath} not found in agents.yaml`
            );
            process.exit(1);
          }

          const [removed] = dependencies.splice(idx, 1);
          await saveDependencies(targetPath, dependencies);
          console.log(`✓ removed ${removed ? dependencyLabel(removed) : repoOrPath} from agents.yaml`);

          await runUpdate();
        },

      "cli/config": (c: Container) => async (): Promise<void> => {
        const path = await c.resolve<Promise<string>>("config/path");
        const cacheDir = c.resolve<string>("config/cacheDir");
        console.log(`Config: ${path}`);
        console.log(`Repo cache: ${cacheDir}`);

        // This command is how to find a settings file that needs fixing, so
        // an invalid one must not make it fail.
        try {
          const machine = await c.resolve<Promise<Layer>>("config/loaded");
          const manifestPath = join(c.resolve<string>("platform/cwd"), "agents.yaml");
          const project = (await c.resolve<(path: string) => Promise<boolean>>("manifest/exists")(manifestPath))
            ? await c.resolve<(path: string) => Promise<Layer>>("manifest/load")(manifestPath)
            : {};
          const settings = mergeLayers([machine, project]);
          if (settings.scripts.length === 0) return;
          console.log("Post-install scripts:");
          for (const { name, command, source } of settings.scripts) {
            console.log(`  ${name}: ${command === false ? "disabled" : JSON.stringify(command)} (from ${source})`);
          }
          if (settings.ignore_scripts) {
            console.log(`  all ignored (ignore_scripts: true in ${project.ignore_scripts === true ? manifestPath : path})`);
          }
        } catch (error) {
          console.warn(`⚠ scripts not shown: ${(error as Error).message}`);
        }
      },
    },
  };
}
