# Architecture

[README](./README.md) | [Configuration](./docs/configuration.md) | [Contributing](./CONTRIBUTING.md)

`agents-config` separates what a project requests from how each coding tool
receives it. Configuration supplies dependencies and targets; target handlers
own installation and cleanup.

## Install Pipeline

```mermaid
flowchart TD
    A[Machine config + project manifest] --> B[Merge settings and validate targets]
    B --> C[Install locked commits or resolve on update]
    C --> D[Discover and select skills and agents]
    D --> E[Resolve name collisions: last wins]
    E --> F[Write dependency resolutions]
    F --> G[Clean up and sync targets, saving ownership]
    G --> H[Run the root's post-install scripts]
```

All enabled targets are validated before dependencies are fetched or installed.
Dependency resolution failures abort before installed content is changed, so
an unavailable repository cannot accidentally turn into a request to prune it.
This is not a transaction across handlers: a later installation failure does
not imply that earlier filesystem changes are rolled back.

Repository dependencies are cloned or updated in the configured cache and
installed from immutable commit snapshots; archive exclusions in
`.gitattributes` apply. Local
`path` dependencies are always read live from disk, without Git operations or
cache snapshots. They reject `ref`; versioned local repositories use `repo`
with a `file://` URI instead. Only repository fetches require Git to be installed.

Discovery reads `skills/<name>/SKILL.md` and agents under `agents/`, or the
folders a dependency names in `paths`, which must resolve inside it. Dependency
selections filter the results. When multiple dependencies provide the same
name, the later dependency in merged order wins; the replacement is reported
and only the winner is installed.

## Configuration Composition

Machine `config.yaml` and project `agents.yaml` share one schema. Scalars,
including `manage_gitignore`, replace; target settings merge by key, and dependency entries with the same
normalized repository or path replace in place. Distinct dependencies append.
This makes dependency order significant for same-name collisions.

Targets execute in first-appearance order, starting with machine configuration.
Overriding a target's settings does not move it. A different explicit `handler`
starts that target's settings fresh; absent or `null` settings use the handler's
defaults. There is no implicit target.

Post-install scripts merge by name, and a later definition replaces the whole
earlier one in place. CLI flags that override settings form a last layer.

## Post-Install Scripts

`src/scripts.ts` runs the merged `scripts.post-install` commands after every
target is synced and the lock and install state are saved, so a failing script
fails the command without affecting ownership records. Commands are argument
lists started without a shell. Only the two settings layers can declare them;
dependency manifests are never loaded. See
[Configuration](./docs/configuration.md#post-install-scripts).

## Ownership and Cleanup

One project-level `agents-lock.json` records dependency resolutions and the
winning sources; it is derived from dependency declarations alone, so it is
identical across machines. Install state, in `<state_dir>/state.json`
(`src/state.ts`), records each target's handler and opaque handler-owned state.
It depends on machine configuration and is ignored by Git through a
`.gitignore` in the state directory. Built-in handler state records concrete
installed paths relative to the project directory. Ownership is per item, not
per destination directory.

- Only recorded paths are candidates for overwrite or removal. Unmanaged
  content is left alone and conflicts are reported.
- Desired owned copies that are missing or modified are restored.
- Stale modified copies, or links replaced by real files, are warned about
  and preserved with their ownership record.
- Copy change detection uses SHA-256 over sorted paths and file contents,
  not file size or modification time.
- Unreadable or unknown-format locks and state files abort rather than
  silently losing ownership. A version 2 lock's `targets` seed the state file
  when none exists; an existing state file wins, since a committed lock may
  carry another machine's state.

When the merged top-level `manage_gitignore` setting is true, built-in flat
handlers synchronize a marked block per target in each destination's
`.gitignore`, using literal patterns for that target's recorded
installed names, including retained modified items. Other text and other
targets' blocks are preserved; all recognized managed blocks are validated for
malformation, duplicates, nesting, and overlap before any block is replaced.
The ignore file itself is not ignored or deleted when its last block is removed,
so an empty file can remain. Git ignore rules do not untrack existing tracked
files and cannot overcome an ignored parent directory.

Ignore synchronization skips and warns about destinations outside the project,
symlink or non-directory ancestors, and symlink or non-regular `.gitignore`
files. Built-in handler state records skipped directories in `ignorePending`
for retry; missing directories need no update. Synchronization also runs after
an installation error, and handler progress is saved on failure. Custom handlers
own their own ignore behavior.

`manage_gitignore` defaults to false. When false, built-in handlers leave ignore
files and existing managed blocks untouched; blocks may become stale until
management is enabled again, and users may remove them manually. Because a
handler switch can require cleanup by the previous built-in handler, enable
management when that cleanup is needed.

Disabled, removed, or handler-switched targets are first passed to their
original handler with an empty request and `enabled: false`. Cleanup runs
before current installs. If the original handler is unavailable, the run
aborts instead of forgetting installed content. A handler switch also aborts when
the old built-in handler retains modified owned installs or pending ignore
cleanup, preserving its state until the reported condition is resolved. Custom
handlers can report blocked cleanup without exposing their state.

The lock also records every merged dependency declaration and its resolved
commit, including dependencies that lose name collisions or select no items.
`install` reuses those commits; `update` resolves current refs and then installs.
An absent lock is resolved on install, while an older ownership-only lock needs
an explicit update. Dependency declaration drift aborts install before mutations;
target settings are not part of dependency resolution. Live paths remain live.
Unchanged locks are not rewritten. Resolution is saved before syncing targets,
and handler progress is saved even if a later handler fails.

## Target Handlers

Each target resolves a `handler/<name>` definition, unless its settings name
another handler. Handlers receive the requested items, merged target settings,
and their previous lock record. Handler defaults are not injected into the
configuration merge.

Built-ins `interop`, `claude`, `opencode`, and `codex` share a flat copy/link
routine but own their destination defaults and unsupported kinds. Codex skips
agents until Markdown-to-TOML conversion exists. Agents for other tools are
installed without conversion.

The `*-interop` handlers resolve and extend the corresponding plain handler
rather than duplicating it. They inspect shared directories at run time, so
`interop` must run before them to expose its installs. Native kinds, such as
OpenCode and Codex skills, need no mirror. For other kinds, requested items
are mirrored per item or installed normally according to configuration;
unrequested entries in shared directories are never mirrored. See
[targets and interop](./docs/configuration.md#targets-and-interop).

Links inside the project are relative so the project can be moved. Links to
machine-local cached dependencies are absolute.

## Application Composition

`src/index.ts` is the CLI host: it adapts the current directory, environment,
and flags, calls `bootstrapApp()`, and dispatches commands through the container.

`src/app.ts` composes keyed lazy services in deterministic order: platform,
config, repository cache, discovery, manifest, lockfile, hashing, installation,
scripts, orchestration, CLI commands, and final host overrides. Targets are configuration
data, not container keys. Handlers are code and therefore container definitions.

A provider passed to `bootstrapApp({ modules })` can add a handler or override
a built-in service. Overriding a plain harness handler also affects its interop
variant. Module loading is currently programmatic; the YAML CLI configuration
does not load JS/TS modules.

Ordinary same-layer internal calls remain plain imports where a container
boundary would add indirection without a meaningful extension point.

## DI Provenance

`src/di/` vendors the unpublished `@uny/di` implementation from
[`UN1Q-com/uny`](https://github.com/UN1Q-com/uny). It is copied into this
repository, not linked at runtime. Local differences cover TypeScript import
adaptation, strict-type compatibility fixes, and provenance comments. Upstream
changes must currently be synchronized manually.
