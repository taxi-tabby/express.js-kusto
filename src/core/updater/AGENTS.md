# updater/ - Framework Self-Update Tooling

A self-updater that fetches framework core (`src/core`) files from GitHub releases and applies them safely.
Because it is an operator-facing CLI, it is **exempt** from the runtime log conventions (English-only, no emoji).

> Important: the updater touches **framework-owned** files only, an allow-list (`isFrameworkOwnedPath` in `analy.ts`):
> `src/core/**` (except `src/core/updater/` itself and the three `lib/types/generated-*-types.ts`), `docs/**`, `src/index.ts`,
> `bin/kusto.js`. The same predicate gates building the map **and** applying it (both the package map and the installed
> map), so a package that lists `src/app/**`, `.env` or a root config cannot write or delete them. Exposed via the unified
> `kusto` CLI as `kusto update <...>`. Because the updater is excluded from its own packages, changes in this folder do
> not reach existing installs through `kusto update`; say so in `docs/07-update-system.md` when they matter.

## Structure

```
updater/
├── paths.ts       # path SSOT: PROJECT_ROOT/UPDATER_DIR/MAP_DIR/PACKAGES_DIR/BACKUPS_DIR/PACKAGE_JSON_PATH
├── checksum.ts    # hash SSOT: SHA-256 default + file-map algo-field back-compat (defaults to md5 when absent)
├── archive.ts     # zip-slip (path-traversal) safe extraction
├── analy.ts       # scan core files → build file map (file map = {path: {checksum, algo}})
├── dependencies.ts # framework vs project dependency comparison
├── generate.ts    # package file map + sources into a zip (release asset)
├── compare.ts     # compare current version vs latest release + extract download URL
└── update.ts      # download → integrity check → plan → backup → apply/rollback
```

Generated artifacts (`map/`, `packages/`, `temp-update/`, `.installed-map.json`) are gitignored, and so are backups (`.kusto/update-backups/`).

## Files

### `paths.ts`
- **Responsibility**: because the updater lives in `src/core/updater/`, its `__dirname` depth differs (`path.resolve(__dirname,'..')` is no longer the repo root), so all paths are derived in one place.
- **Key exports**: `PROJECT_ROOT` (= three levels up, the base for applying updates), `UPDATER_DIR`, `MAP_DIR`, `PACKAGES_DIR`, `BACKUPS_DIR` (`.kusto/update-backups`, outside `src`), `PACKAGE_JSON_PATH`.

### `checksum.ts`
- **Responsibility**: the hash SSOT shared by the generator and the applier. When an entry has no `algo`, it is interpreted as the legacy format (md5) for back-compat.
- **Key exports**: `ChecksumAlgo`, `DEFAULT_ALGO` ('sha256'), `FileMap`/`FileMapEntry`, `hashBuffer`, `checksumFile`, `entryAlgo`, `matchesEntry`.

### `archive.ts`
- **Responsibility**: during ZIP extraction, reject any entry that points outside the extraction root (`../`/absolute path) (zip-slip protection).
- **Key exports**: `isEntryInsideRoot` (pure guard, unit-tested), `extractZipSafe`.

### `analy.ts`
- **Responsibility**: the ownership allow-list and the file map built from it. `shouldSkipDirectory(dirName, relativePath)` only prunes directories that cannot hold framework files. Also honors `.gitignore`. Sets `algo: sha256` explicitly.
- **Key exports**: `isFrameworkOwnedPath(relativePath)` (rejects backslashes and non-normalised paths), `generateFileMap(outputDir?)`, `runAnalysis()`, `shouldSkipDirectory`.

### `dependencies.ts`
- **Responsibility**: the package carries `framework-dependencies.json`; the applier prints how the project's `package.json` differs from it (the updater never edits `package.json`).
- **Key exports**: `DEPENDENCIES_FILE`, `readDependencies(file)`, `dependencyDifferences(project, framework)`.

### `generate.ts`
- **Responsibility**: package source files into a zip based on the file map (`file-map/` + `files/` + `framework-dependencies.json`). Produces the release asset.
- **Key exports**: `generateAndCompress(outputDir?)`, `compressFilesFromMap(...)`, `compressFromExistingMap(...)`.

### `compare.ts`
- **Responsibility**: compare the current `package.json` version against the latest GitHub release, and extract the asset (zip/file map) download URL.
- **Key exports**: `checkForUpdates()`, `runUpdateCheck()`, `ComparisonResult`.

### `update.ts`
- **Responsibility**: download → zip-slip-safe extraction → integrity check (against the authoritative file map) → plan (create/update/delete) → backup → apply, with rollback on failure. Uses `.installed-map.json` for deletion detection. Refuses a map without framework files, lists skipped entries and locally modified files that will be overwritten, and backs up to a new timestamped folder per run (kept with `keepBackup` or when local edits were overwritten; never touched by a later run or `--dry-run`). End of input at the confirmation is a failure (exit 1); answering `n` exits 0.
- **Key exports**: `performUpdate(options)`, `runUpdate(options?)`, `UpdateOptions` (dryRun/yes/packagePath/keepBackup).

## Dependency / Trust Model

- The standard import path is `@core/updater/<file>`. `@core` (src/core) is the single root.
- The runtime core (`src/index.ts`/`src/app`/`src/core/lib`) does **not** import the updater (not included in the server bundle). Conversely, the updater enables aliases via `registerModuleAliases(PROJECT_ROOT)` (from `@ext`'s `external/moduleAliases`, imported by relative path) in `compare`/`generate`/`update`, using the `paths.ts` `PROJECT_ROOT` as the explicit module-alias base.
- The trust basis is **HTTPS (github.com) + release ownership**. Integrity verification only detects corruption/partial transfers; since there is no code signing, it does not guarantee cryptographic authenticity against release forgery. For details, see `docs/07-update-system.md`.
