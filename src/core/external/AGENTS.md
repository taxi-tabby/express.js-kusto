# external/ - third-party library wrappers / general-purpose helpers

The leaf tier that provides the logging subsystem — a wrapper around a third-party library (winston) adapted to the framework's conventions — plus general-purpose utility functions that depend on no tier. It imports nothing anywhere inside core (zero intra-core dependencies); every other tier imports toward it (a pure bottom layer).

## Structure

```
external/
├── winston.ts   # logging subsystem: custom levels/colors/emojis, env-aware console level, safe serialization + sensitive-data masking, log singleton
├── moduleAliases.ts  # registerModuleAliases(projectRoot): path alias registration for `require` with an explicit project root (workspace/monorepo safe)
├── projectRoot.ts    # project root for a source or npm-installed core
├── nodeRequire.ts    # Node's real require, invisible to webpack and TypeScript
└── util.ts      # general-purpose helpers: slash normalization, elapsed-time formatting, timeout race, pluralize/singularize, pagination cursor
```

## winston.ts — logging subsystem (leaf, zero intra-core dependencies)

A single module that layers project-specific log levels/format/serialization policy on top of winston + winston-daily-rotate-file. Its only external dependencies are `winston`, `winston-daily-rotate-file`, `logform`, and the Node built-ins `path`/`fs`; it imports no core-internal module whatsoever.

Main exports:
- `log` (default + named) — a winston `Logger` singleton with custom level methods. Level methods (PascalCase): `Error`, `Warn`, `Info`, `Debug`, `Silly`, `SQL`, `Route`, `SessionDeclaration`, `Footwalk`, `Email`, `Auth` (plus a lowercase `error` alias for winston's exception handling). Used globally across the core/app runtime via `import { log } from '@ext/winston'`.
- `logger` — an auxiliary utility object: `startTimer(label)` (hrtime-based performance timer), `httpRequest(method,url,statusCode,duration)`, `dbQuery(query,duration?,params?)`.
- `LogLevelName` — a level-name union type derived from the `LOG_SETTINGS` keys.
- `normalizeLevel(raw)` — resolves an arbitrary string/alias/`silent`·`off`·`none` to a canonical level name or `'silent'`/`null` (for `LOG_LEVEL` normalization).
- `resolveConsoleLevel(env?)` — determines the console transport level. Precedence: `LOG_LEVEL` > per-environment default (production=`Info`, test=`Error`, otherwise=`Debug`). Since the dev default is `Debug`, `Silly` is hidden by default.
- `isColorEnabled(env?, isTTY?)` — whether ANSI color is used. Respects the `NO_COLOR` standard, honors `FORCE_COLOR` as a force, and is disabled on non-TTY.
- `toSafeJson(value, opts?)` — converts to a JSON-safe structure, guarding against every case where `JSON.stringify` could throw (circular references, `BigInt`, functions, symbols, `Error`, `Buffer`, `Date`, `Map`/`Set`, throwing getters, depth overflow).
- `safeStringify(value, opts?)` — cleans up via `toSafeJson`, then serializes. Never throws on any input and masks sensitive keys to `[REDACTED]`.

Key internal behavior: `LOG_SETTINGS` is the single source of truth for levels/colors/emojis (`customLevels`/`customColors`/`customEmojis` are derived from it). Dev uses a human-readable colored line (TTY only); prod uses one-line JSON. Sensitive-key matching is composed of `SUBSTRING_TOKENS` (partial match) + `WORD_TOKENS` (whole-word, e.g. `pwd`/`ssn`/`jwt`); disable it with `LOG_REDACT=false`, add extra keys with `LOG_REDACT_KEYS=a,b`. Daily-rotating file logs are tuned via `LOG_DIR`/`LOG_MAX_SIZE`/`LOG_MAX_FILES`/`LOG_FILE_LEVEL`, and on log-directory creation failure (`ensureLogDirectory`) or transport initialization failure they degrade gracefully to console-only instead of throwing. Transport write failures (`log.on('error')`) are routed to stderr so they do not kill the process. Uncaught exceptions and unhandled rejections are logged and the process keeps running (`exitOnError: false`), but `process.exitCode` is set to 1 so a failed one-shot job does not exit 0. Settings are read once when the module is evaluated: env files must be loaded first (`@lib/config/bootEnv`; this leaf must not import it).

## util.ts — general-purpose helpers (leaf, zero dependencies)

A collection of small helpers with no external or internal imports at all. Shared across the core for string paths/timeouts/pagination/word transformations.

Main exports:
- `normalizeSlash(input)` — collapses consecutive slashes (`//+`) into a single `/` (URL/path normalization).
- `getElapsedTimeInString(endTime)` — formats a `process.hrtime` `[seconds, nanoseconds]` tuple into a string in the form `"1.2s (1234ms)"`.
- `withTimeout(promise, timeoutMs, createError)` — waits for `promise` at most `timeoutMs`, then rejects with `createError()`. The timer is always cleared, so it never keeps a finished process alive.
- `pluralize(word)` — simple English-rule pluralization (`s`/`x`/`ch`/`sh`→`+es`, `y`→`ies`, otherwise `+s`).
- `singularize(word)` — singularization by the inverse of `pluralize`'s rules (`ies`→`y`, `ses`/`xes`/`ches`/`shes`→`-es`, strips a trailing `s` except for `ss`).
- `createPaginationCursor(total)` — generates a base64 pagination cursor in a TypeORM-compatible format.

## nodeRequire.ts — Node's real `require` (leaf)

- `nodeRequire` is `createRequire(__filename)`: it resolves from this file, or from `server.js` inside a bundle. Use it for packages a project may not have installed (the Prisma adapters) and for files copied next to the bundle (generated Prisma clients). A literal `import()` of an uninstalled package breaks typecheck and webpack, and a non-literal one becomes an empty webpack context that never finds the package.

## moduleAliases.ts — explicit-root path alias registration (leaf)

- `registerModuleAliases(projectRoot)` reads `_moduleAliases` from `projectRoot/package.json` (never from a `package.json` guessed from the cwd, which breaks under hoisted workspaces) and wraps `Module._resolveFilename`, the only hook for `require` in Node 20. The longest matching alias wins; `@` does not match `@scope/name`. `_moduleDirectories` of the former `module-alias` package is not supported. Runs once per process (first root wins), so the `src/core/index.ts` barrel is a no-op when the entrypoint already registered. Does nothing in a webpack bundle: aliases are resolved at build time.

## projectRoot.ts — project root of a core folder (leaf)

- `resolveProjectRoot(coreDir)`: the project root for a core folder. Two levels above `src/core`; the cwd when `coreDir` has its own `package.json` (installed as the npm package).
- `isInstalledPackage(coreDir)`: whether that `package.json` exists.
- `findDependentProject(packageName, from)`: the first folder from `from` upward whose `package.json` lists the package in `dependencies` or `devDependencies`, or `undefined`. Other `package.json` files on the way (Prisma writes one into each generated client) are skipped.
- It must be imported by **relative path** (aliases are not registered yet) and uses only Node built-ins. Entrypoints (`src/index.ts`, `core/index.ts`, `core/cli/kusto.ts`, `core/scripts/kusto-db-cli.ts`, `core/updater/*`) compute the root from their own location and call it before any `@...` import. In the npm package the two CLI files skip this, because the imports there are already relative.

## Import rules / layering

- The canonical import path is not the single `@lib` root but the alias `@ext`: `@ext/winston`, `@ext/util` (= `src/core/external/*`). `@ext` is a dedicated alias pointing at `src/core/external` (distinct from `@lib` = `src/core/lib`).
- **Layering direction**: external is the lowest layer of core (leaf). Its files import nothing from inside core (outbound dependencies = winston-family/Node built-ins only), and higher tiers (lib and core in general, app) import toward it one-directionally. Because it is a safe bottom layer with no circular risk, it can be freely pulled in from anywhere.
