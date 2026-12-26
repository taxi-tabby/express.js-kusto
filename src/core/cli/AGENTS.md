# cli/ - Unified `kusto` CLI

The single operator-facing command-line entry for the framework. `kusto.ts` mounts the existing tools (dev server, db CLI, updater, type generation, extension build hooks, dev monitor) under one `commander` tree. Exposed as the `kusto` bin (`bin/kusto.js` registers `ts-node` and requires `src/core/cli/kusto.ts`) and as `npm run kusto -- <...>`. In the npm package `@expressjs-kusto/core`, the compiled `cli/kusto.js` is the bin itself and runs without `ts-node`.

Because it is operator-facing terminal output, it is **exempt** from the runtime log conventions: `console.*`, emoji and Korean are allowed here (do not normalize them).

## Structure

```
cli/
├── kusto.ts            # commander root: dev / db / update / monitor (top) / generate / extensions / release
├── migrate.ts          # `kusto migrate`: src/core project -> npm package (registered only in the npm package)
├── zipUpdate.ts        # `kusto update` for projects that keep the core in src/core (not in the npm package)
├── dev/                # `kusto dev`: development server with restart on change (Node built-ins only)
│   ├── runDev.ts       # steps, debounce, signals
│   ├── sourceWatcher.ts # which files count, watching on each OS
│   └── supervisor.ts   # runs the steps one after another, ends the whole process tree
└── monitor/            # `kusto monitor` htop-style TUI (zero runtime deps)
    ├── monitorTui.ts   # I/O: polls GET /__kusto/metrics, handles resize/keys/cleanup
    ├── render.ts       # pure frame renderer (snapshot + terminal size -> string)
    └── ansi.ts         # pure ANSI helpers (colors, bars, sparklines, width-aware pad/truncate)
```

## Files

### kusto.ts
- **Responsibility**: process entry point. With the core in `src/core`, calls `registerModuleAliases(projectRoot)` (`@ext/moduleAliases`) before any `@`-alias import. Then builds the command tree and runs `parseAsync(process.argv)` (an uncaught error prints its message and exits 1).
- **Two installations** (`isInstalledPackage`): with the core in `src/core`, commands run in the cwd. In the npm package, a `preAction` hook first moves to the project root (`findDependentProject`), so subfolders work; without a project every command except `monitor` fails. The hook runs after option parsing, so an option that takes a file path must resolve it while parsing (`path.resolve` as the option parser).
- **Commands**:
  - `kusto dev [--serve]` — `runDev` (`./dev/runDev`, lazy).
  - `kusto db <...>` — mounts the `program` exported by `@core/scripts/kusto-db-cli` (renamed `db`).
  - `kusto update check | apply [--dry-run] [-y|--yes] [--package <zip>] [--keep-backup] | build` — from `./zipUpdate`, required only when the core is in `src/core`. In the npm package `kusto update` changes nothing, prints the `npm install` command and exits 1.
  - `kusto migrate [--apply] [--core <spec>]` — `runMigrate` (`./migrate`, lazy); only in the npm package.
  - `kusto monitor` (alias `top`) `[--url] [--host] [--port] [--interval]` — loads the `.env` files like the server (`loadEnvFiles`), then `runMonitor` (`./monitor/monitorTui`). Port: `--port`, then an exported `PORT`, then `PORT` from `.env`, then 3000.
  - `kusto generate [--build]` — spawns `node src/core/scripts/generate.js` (child process, inherits stdio, exits with its status).
  - `kusto extensions build [--production]` — lazily requires `@lib/extensions/loadExtensions` + `extensionRegistry` and runs every extension's `onBuild` hook. In the npm package it first registers the project's aliases and `ts-node` in transpile-only mode, because activation files are TypeScript and their `declare module '@lib/...'` cannot be resolved without the core's types in the program.
  - `kusto release <...>` — mounted from `packages/release/command.js` when that file exists, which is only in the framework repository. Neither the zip update nor the npm package contains `packages/`. See `packages/release/AGENTS.md`.
- **Exports**: none (side-effecting entry module).

### migrate.ts
- **Responsibility**: moves a project that keeps the core in `src/core` to the npm package. Preview by default, `--apply` changes files, `--core <spec>` installs another version or a tarball. Run in the project root (no project lookup).
- **Never loses user work**: refuses to start with uncommitted, untracked-by-git or hidden (skip-worktree) project files, Express 4, a workspace package, or `src/core` files whose content was never released (`migration.json`, written by `packages/core/build.js` from the git history; CRLF checkouts match too). Deletes only unmodified framework files: `src/core`, `bin/kusto.js`, `tsconfig.core-strict.json` and the framework's own `tests/**/*.test.ts`. Ignored files are deleted only when they are regenerated (`tmp/`, `generated-*`); others, such as backups of the old updater, stay and are listed. The package is installed and checked first, so a failed install leaves the core alone.
- `src/index.ts` and `webpack.config.js` are replaced only when unmodified; when modified or missing, the lines to carry over are printed, the build is skipped and the exit code is 1. Then `build` and `typecheck` run.
- **Exports**: `runMigrate(root, coreDir, options)` (returns the exit code), `rewriteTsconfig`, `rewritePackageJson`, `packageSpec` (a bare version or tag means the core, not an npm package of that name), `blobIds`, types `MigrationData`, `MigrateOptions`.

### zipUpdate.ts
- **Responsibility**: the `update` command tree over `runUpdateCheck` (`@core/updater/compare`), `runUpdate` (`@core/updater/update`) and `generateAndCompress` (`@core/updater/generate`). `check` and `apply` end with a notice about `kusto migrate` (zip updates end with 0.4.0). Left out of the npm package together with the updater, so `kusto.ts` must not import it statically.
- **Exports**: `updateCommand`.

### dev/runDev.ts
- **Responsibility**: `kusto dev`. Runs `kusto db generate --all`, `generate.js` and `ts-node src/index.ts` (`--serve`: `generate.js --build` and `dist/server.js`), each as a direct `node` child without a shell or npm, and repeats all of them 1 second after the last change. Always sets `NODE_ENV=development`. Must not load `.env` in its own process: the children would see those values as shell values and ignore later edits of the file. SIGINT/SIGTERM/SIGHUP stop everything and exit 0; a second signal does not wait. `rs` + Enter restarts (terminal only). When a step or the server ends, it waits for the next change.
- **Exports**: `runDev(root, options)`, type `DevOptions`.

### dev/sourceWatcher.ts
- **Responsibility**: `isSource` (extension; not a test, not in `node_modules` or `src/app/db/*/client`, which the restart itself writes) and `watchSources` (`src` plus `.env*` in the root).
- Windows and macOS use one recursive `fs.watch`. Linux uses one watcher per folder, because the recursive mode of Node 20 loses a file after two atomic saves (vim, `sed -i`). Do not use the per-folder mode on Windows: it blocks renaming parent folders.

### dev/supervisor.ts
- **Responsibility**: `Supervisor` starts a run only after the previous process tree has ended, so the port is free. POSIX: each child leads its own process group, which gets the signal, then SIGKILL after 5 seconds; what the child leaves behind is killed right after it exits. Windows: `taskkill /T /F`; on Ctrl+C the children receive it from the console, so it waits first.
- **Exports**: `Supervisor` (`restart()`, `stop(signal)`, `kill()`), type `SupervisorOptions`.

### monitor/monitorTui.ts
- **Responsibility**: the TUI runner — polls the dev server's metrics endpoint (`MONITOR_PATH` from `@lib/devtools/monitor/monitorTypes`) on an interval, redraws via `renderFrame`, reacts to terminal resize and `q`/Ctrl-C, restores the screen on exit.
- **Exports**: `interface MonitorRunOptions` (`url?`, `host?`, `port?`, `interval?`), `runMonitor(opts)`.

### monitor/render.ts
- **Responsibility**: pure renderer — `MonitorSnapshot | null` + `{ cols, rows, ... }` -> one frame string (btop-style boxes for process / requests / DB / routing). No I/O.
- **Exports**: `interface RenderOptions`, `renderFrame(snap, opts)`.

### monitor/ansi.ts
- **Responsibility**: dependency-free ANSI primitives, all pure.
- **Exports**: color helpers (`bold`, `dim`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `gray`, `border`), `screen` control sequences, `visibleLength`, `truncate`, `padEnd`, `padStart`, `bar`, `meter`, `boxLines`, `sideBySide`, `sparkline`, `humanBytes`, `humanDuration`, `commafy`.

## Dependency direction

- **Outbound**: `cli` is a top-level operator entry like `bootstrap`; it depends on `@core/scripts/kusto-db-cli`, `@core/updater/*` (only through `zipUpdate.ts`), `@lib/extensions/*` (lazy), `@lib/devtools/monitor/monitorTypes` (types + path constant only — the `MonitorSnapshot` contract shared with the server), `@lib/config/envFiles`, `@ext/moduleAliases`, `@ext/projectRoot`, `@ext/winston` (passed to extension build hooks), `commander`.
- **Inbound**: only `bin/kusto.js`, the `kusto` npm script and the npm package's `bin`. No runtime module (`bootstrap`, `lib/*`) imports `cli` — it is not part of the server bundle.
