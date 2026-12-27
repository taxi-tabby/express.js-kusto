# external/ - logger and general-purpose helpers

The leaf tier that provides the logging subsystem plus general-purpose utility functions that depend on no tier. It uses only Node built-ins and imports nothing from elsewhere inside core; every other tier imports toward it (a pure bottom layer).

## Structure

```
external/
├── winston.ts   # the framework logger: levels/colors/emojis, env settings, safe serialization + sensitive-data masking, line format, `log` singleton
├── leveledLogger.ts  # LeveledLogger: arguments -> record -> line -> sinks; child, add/remove, uncaught exceptions
├── logOutputs.ts  # LogOutputs: outputs added at run time, holding lines until they are connected, console fallback
├── logBatch.ts  # LogBatch: queue, batching, retry and drain of one external output
├── logFile.ts   # LogFile: append file with daily/size rotation, gzip and retention
├── moduleAliases.ts  # registerModuleAliases(projectRoot): path alias registration for `require` with an explicit project root (workspace/monorepo safe)
├── projectRoot.ts    # project root for a source or npm-installed core
├── nodeRequire.ts    # Node's real require, invisible to webpack and TypeScript
└── util.ts      # general-purpose helpers: slash normalization, elapsed-time formatting, timeout race, pluralize/singularize, pagination cursor
```

## winston.ts — the framework logger

Reads the settings, builds the sinks and exports the singleton. It used to wrap the `winston` package; the file name stays because `@ext/winston` is a public path. Imports only `./leveledLogger`, `./logFile` and Node built-ins.

`LOG_OUTPUTS` (comma-separated, case-insensitive) selects the outputs: `console`, `file` (all four files; without it no folder is created), the name of an output added with `log.addOutput()`, or `none`. Unset means console, file and every added output. If `file` is the only output and its folder cannot be created, the console is used.

Main exports:
- `log` (default + named) — a `LeveledLogger` singleton with custom level methods. Level methods (PascalCase): `Error`, `Warn`, `Info`, `Debug`, `Silly`, `SQL`, `Route`, `SessionDeclaration`, `Footwalk`, `Email`, `Auth` (plus a lowercase `error` alias, the level of uncaught-exception records). Used globally across the core/app runtime via `import { log } from '@ext/winston'`.
- `logger` — an auxiliary utility object: `startTimer(label)` (hrtime-based performance timer), `httpRequest(method,url,statusCode,duration)`, `dbQuery(query,duration?,params?)`.
- `LogLevelName` — a level-name union type derived from the `LOG_SETTINGS` keys.
- `normalizeLevel(raw)` — resolves an arbitrary string/alias/`silent`·`off`·`none` to a canonical level name or `'silent'`/`null` (for `LOG_LEVEL` normalization).
- `resolveConsoleLevel(env?)` — determines the console transport level. Precedence: `LOG_LEVEL` > per-environment default (production=`Info`, test=`Error`, otherwise=`Debug`). Since the dev default is `Debug`, `Silly` is hidden by default.
- `isColorEnabled(env?, isTTY?)` — whether ANSI color is used. Respects the `NO_COLOR` standard, honors `FORCE_COLOR` as a force, and is disabled on non-TTY.
- `toSafeJson(value, opts?)` — converts to a JSON-safe structure, guarding against every case where `JSON.stringify` could throw (circular references, `BigInt`, functions, symbols, `Error`, `Buffer`, `Date`, `Map`/`Set`, throwing getters, depth overflow).
- `safeStringify(value, opts?)` — cleans up via `toSafeJson`, then serializes. Never throws on any input and masks sensitive keys to `[REDACTED]`.

Key internal behavior: `LOG_SETTINGS` is the single source of truth for levels/colors/emojis (`customLevels`/`customColors`/`customEmojis` are derived from it). Dev uses a human-readable colored line (TTY only); prod uses one-line JSON. Sensitive-key matching is composed of `SUBSTRING_TOKENS` (partial match) + `WORD_TOKENS` (whole-word, e.g. `pwd`/`ssn`/`jwt`); disable it with `LOG_REDACT=false`, add extra keys with `LOG_REDACT_KEYS=a,b`. Daily-rotating file logs are tuned via `LOG_DIR`/`LOG_MAX_SIZE`/`LOG_MAX_FILES`/`LOG_FILE_LEVEL`; an unreadable size or retention is reported and the default is used (an unknown `LOG_FILE_LEVEL` silently means `Info`). If the log directory cannot be created, only the console is used. The logger's own problems (`[logger] ...`) go to stderr and never kill the process. Uncaught exceptions and unhandled rejections are logged (also to `exceptions.log` / `rejections.log`) and the process keeps running, but `process.exitCode` is set to 1 so a failed one-shot job does not exit 0. Settings are read once when the module is evaluated: env files must be loaded first (`@lib/config/bootEnv`; this leaf must not import it).

## leveledLogger.ts — records and dispatch

- `LeveledLogger.create({ levels, level, sinks, format })` returns a logger with one method and one `is<Level>Enabled()` per level. Log calls never throw: failures become an `error` event.
- Arguments: `(message)`, `({ message, ...meta })`, `(Error)`, `(message, meta)`, `(message, Error)` (its message is appended, its stack/cause/own properties are kept). Passed objects are never modified. Non-object meta is dropped. `toRecord` is the only place with these rules.
- An unknown level is not written and becomes an `error` event. `defaultMeta` is merged into every record, below `child` meta.
- `log`, `child`, `isLevelEnabled`, `level`, `silent`, `defaultMeta`, `transports`, `add`, `remove`, `flush`, `end`, `close` follow winston 3. `addOutput`, `outputsReady` and `drain` belong to `LogOutputs` (below). `remove` also takes a built-in output from `transports`. `add` takes an objectMode `Writable`; winston transports (readable-stream 3, without `writableObjectMode`) work because the stream state is checked, records carry `Symbol.for('level')`/`'message'`/`'splat'` and `pipe`/`unpipe` are emitted with the logger. Not supported: `query`, `stream`, `profile`, `startTimer`, `configure`, `clear`.
- `LogSink`: a line output. `only` limits it to one crash kind regardless of level. If a crash record reaches no sink it goes to stderr.
- `LogSink.write(line, toEntry)`: `line` is the console/file format; `toEntry()` builds the external `LogEntry` (always masked JSON) once per record.
- `watchProcess(onExit)` registers the exception, rejection, `beforeExit` (sends what is queued) and `exit` listeners. `close()` removes all of them, so a reloaded module does not leave listeners behind.

## logOutputs.ts — external outputs

- `add(options)` (= `log.addOutput`): returns `false` when `LOG_OUTPUTS` does not select the name (`isOutputSelected(name)` asks first); throws on a duplicate name or unknown level. Default level: `LOG_FILE_LEVEL`.
- Until `ready()` (= `log.outputsReady()`, called by `Core` after the extensions' `onInit`), lines up to the default level are held and handed over on `add`. The wait also ends when every selected name is added, after 10,000 lines or 30 seconds, and on `beforeExit`, `exit` and `close`. Selected names still missing are reported on stderr and, if there is no other output, the console is used until one is added. A held line does not count as written, so a crash record without another output is on stderr at once.
- `leave()` (on `exit`, `close` and `remove`): lines not sent go to stderr; for those the console or a file has too, only their number.
- On `beforeExit` the queue is drained once, so a listener that logs every time cannot keep the process alive.

## logBatch.ts — one external output

- Sends one batch at a time, in order: when `maxEntries`/`maxBytes` are reached or after `intervalMs`. A rejected batch is sent again with exponential backoff, at most 0.5 s apart while draining (at-least-once delivery); an error with `retryable: false` drops the batch. Over `maxQueuedBytes` the oldest lines are dropped. Failure, recovery and drops are reported on stderr.
- Its timers never keep the process alive; `drain(timeoutMs)` does. Uses `node:timers`, so jest fake timers do not affect it.

## logFile.ts — rotating append file

- `LogFile`: writes are synchronous: the first line of a tick at once, the rest of the tick with one write (at once when `sync` is set, after `close()`, or when 64K characters are waiting). Nothing is lost on `process.exit()`, and a killed process still leaves the first line. `setImmediate` comes from `node:timers`, so jest fake timers do not hold logs back.
- Names: `<day>.log`, `<day>.log.1`, `.2`, ...; finished files become `.gz` (written to `.gz.tmp` first, `wx` so only one process compresses a file). Without `%DATE%` the file never rotates.
- No state file: the current file, the next number and what to delete come from the folder listing and `fstat`, so several processes can share a folder and a file deleted from outside is recreated. An existing `.gz` is never overwritten. Retention (`removeExpired`, run when any log file opens via `onOpen`) removes only names of its own pattern.
- `ensureDirectory`, `parseLogSize`, `parseLogRetention`, `formatTimestamp` (also the record timestamp).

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
- It must be imported by **relative path** (aliases are not registered yet) and uses only Node built-ins. Entrypoints (`src/index.ts`, `core/index.ts`, `core/cli/kusto.ts`, `core/scripts/kusto-db-cli.ts`) compute the root from their own location and call it before any `@...` import. In the npm package the two CLI files skip this, because the imports there are already relative.

## Import rules / layering

- The canonical import path is not the single `@lib` root but the alias `@ext`: `@ext/winston`, `@ext/util` (= `src/core/external/*`). `@ext` is a dedicated alias pointing at `src/core/external` (distinct from `@lib` = `src/core/lib`).
- **Layering direction**: external is the lowest layer of core (leaf). Its files import nothing from inside core (outbound dependencies = Node built-ins only), and higher tiers (lib and core in general, app) import toward it one-directionally. Because it is a safe bottom layer with no circular risk, it can be freely pulled in from anywhere.
