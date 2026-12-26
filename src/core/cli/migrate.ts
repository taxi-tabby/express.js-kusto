import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * `kusto migrate` — 코어를 `src/core` 에 복사해 쓰던 프로젝트를 npm 패키지로 바꾼다(npm 패키지에만 있는 명령).
 *
 * 사용자의 작업을 잃지 않는 것이 먼저다: 커밋하지 않은 변경이나 직접 고친 코어 파일이 있으면 시작하지 않고,
 * 지우는 파일은 이 저장소가 배포한 적 있는 내용과 똑같거나 다시 생성되는 것뿐이다. 되돌리기는 git 으로 한다.
 */

const CORE = 'src/core';
const GENERATED = '.kusto/generated/**/*.ts';

/** 패키지를 만들 때 git 기록에서 뽑아 넣는 자료(`packages/core/build.js`). */
export interface MigrationData {
    /** 지금까지 배포한 프레임워크 파일의 git blob 해시 앞 12자리. */
    blobs: string[];
    /** 원본 그대로일 때 새 내용으로 바꾸는 파일. */
    files: Record<string, string>;
}

export interface MigrateOptions {
    apply?: boolean;
    /** 설치할 패키지. 기본값은 지금 실행 중인 버전. */
    core?: string;
}

interface CorePackage {
    name: string;
    version: string;
    dependencies: Record<string, string>;
}

interface PackageJson {
    bin?: string | Record<string, string>;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    _moduleAliases?: Record<string, string>;
}

const readText = (file: string): string => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');

/** git 이 매기는 해시. CRLF 로 받은 파일은 LF 로 바꾼 해시도 함께 돌려준다. */
export function blobIds(content: Buffer): string[] {
    const id = (body: Buffer): string =>
        crypto
            .createHash('sha1')
            .update(`blob ${body.length}\0`)
            .update(body)
            .digest('hex')
            .slice(0, 12);
    const lf = Buffer.from(content.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
    return [id(content), id(lf)];
}

/** 별칭을 패키지로 돌리고 `include` 에 생성 폴더를 더한다. 주석과 모양을 지키려고 글자만 고친다. */
export function rewriteTsconfig(text: string, packageName: string): string {
    return text
        .replace(
            /("@(?:core|lib|ext)(?:\/\*)?"\s*:\s*\[\s*")(?:\.\/)?src\/core(?=[/"])/g,
            `$1./node_modules/${packageName}`,
        )
        .replace(/("include"\s*:\s*\[)([^\]]*)\]/, (whole, open: string, body: string) => {
            const coversApp = /"(?:\.\/)?(?:src\/)?\*\*\/\*(?:\.tsx?)?"/.test(body);
            if (!coversApp || body.includes('.kusto/generated')) return whole;
            return `${open}${body.replace(/,?(\s*)$/, `, "${GENERATED}"$1`)}]`;
        });
}

/** 전환하면서 없어지는 스크립트와 파일. */
const REMOVED =
    /\b(?:updater:(?:generate|check|compare|update)|typecheck:core-strict)\b|bin\/kusto\.js/;

/** 업데이터, 예전 코어, 예전 `webpack.config.js` 가 쓰던 패키지. */
const NO_LONGER_USED = [
    'archiver',
    'yauzl',
    '@types/archiver',
    '@types/yauzl',
    'body-parser',
    'cookie-parser',
    'cors',
    'ejs',
    '@types/cookie-parser',
    '@types/cors',
    'dotenv',
    'module-alias',
    '@types/ejs',
    'copy-webpack-plugin',
    'webpack-node-externals',
];

const POSTINSTALL = 'kusto generate || echo "[kusto] type generation skipped"';

/** `package.json` 을 고치고, 자동으로 바꿀 수 없는 스크립트의 이름을 돌려준다. */
export function rewritePackageJson(pkg: PackageJson, packageName: string): string[] {
    const scripts = (pkg.scripts ??= {});
    const packaged = `node_modules/${packageName}`;
    const commands: [RegExp, string][] = [
        [/ts-node (?:\.\/)?src\/core\/cli\/kusto\.ts/g, 'kusto'],
        [/ts-node (?:\.\/)?src\/core\/scripts\/kusto-db-cli\.ts/g, 'kusto db'],
        [/node (?:\.\/)?src\/core\/scripts\/generate\.js/g, 'kusto generate'],
        [
            /node (?:\.\/)?src\/core\/scripts\/clean-tmp\.js/g,
            `node ${packaged}/scripts/clean-tmp.js`,
        ],
    ];
    for (const [name, original] of Object.entries(scripts)) {
        // 업데이터와 코어 자체의 검사는 대상이 사라진다.
        if (
            /^ts-node (?:\.\/)?src\/core\/updater\/\w+\.ts$/.test(original) ||
            /^(pre)?typecheck:core-strict$/.test(name)
        ) {
            delete scripts[name];
            continue;
        }
        scripts[name] = commands.reduce((text, [from, to]) => text.replace(from, to), original);
    }

    const { postinstall } = scripts;
    if (!postinstall || /src\/core\/scripts\/generate'?\)?\.generateAll/.test(postinstall)) {
        scripts.postinstall = POSTINSTALL;
    } else if (!postinstall.includes('kusto generate')) {
        scripts.postinstall = `${postinstall} && (${POSTINSTALL})`;
    }
    if (scripts.typecheck && scripts.generate) scripts.pretypecheck ??= 'npm run generate';

    if (typeof pkg.bin === 'object' && /^(\.\/)?bin\/kusto\.js$/.test(pkg.bin.kusto ?? '')) {
        delete pkg.bin.kusto;
        if (Object.keys(pkg.bin).length === 0) delete pkg.bin;
    }
    for (const [alias, target] of Object.entries(pkg._moduleAliases ?? {})) {
        pkg._moduleAliases![alias] = target.replace(/^(?:\.\/)?src\/core(?=\/|$)/, `./${packaged}`);
    }
    return Object.keys(scripts).filter(
        (name) => scripts[name]!.includes(CORE) || REMOVED.test(scripts[name]!),
    );
}

/** 들여쓰기와 줄바꿈을 지켜 JSON 을 다시 적는다. */
function formatJson(original: string, value: unknown): string {
    const indent = /^[ \t]+(?=")/m.exec(original)?.[0] ?? '    ';
    const text = JSON.stringify(value, null, indent) + '\n';
    return original.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class Migration {
    private readonly known: Set<string>;
    readonly blockers: string[] = [];
    /** 새 내용으로 쓸 파일. `package.json` 은 설치가 고치므로 여기 넣지 않는다. */
    readonly writes = new Map<string, string>();
    readonly deletes: string[] = [];
    /** 사용자가 고쳐야 프로젝트가 동작하는 것. */
    readonly manual: string[] = [];
    readonly notes: string[] = [];

    constructor(
        private readonly root: string,
        private readonly core: CorePackage,
        private readonly data: MigrationData,
    ) {
        this.known = new Set(data.blobs);
    }

    private git(...args: string[]): string {
        const result = spawnSync('git', args, {
            cwd: this.root,
            encoding: 'utf8',
            maxBuffer: 1 << 28,
        });
        if (result.error) throw new Error(`Could not run git: ${result.error.message}`);
        if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
        return result.stdout;
    }

    private list(...args: string[]): string[] {
        return this.git('ls-files', '-z', ...args)
            .split('\0')
            .filter((file) => file && fs.existsSync(this.at(file)));
    }

    at(file: string): string {
        return path.join(this.root, file);
    }

    private isOriginal(file: string): boolean {
        return blobIds(fs.readFileSync(this.at(file))).some((id) => this.known.has(id));
    }

    plan(): void {
        const changes = this.git(
            'status',
            '--porcelain',
            '--untracked-files=all',
            '--',
            '.',
        ).trimEnd();
        if (changes) {
            this.blockers.push(`Commit or discard these changes first:\n${changes}`);
        }
        const tracked = this.list();
        const untracked = ['package.json', 'tsconfig.json', `${CORE}/index.ts`].filter(
            (file) => !tracked.includes(file),
        );
        if (untracked.length) {
            this.blockers.push(
                `Git does not track ${untracked.join(', ')}, so changes could not be undone`,
            );
            return;
        }
        this.planProject();
        this.planCore(tracked.filter((file) => file.startsWith(`${CORE}/`)));
        const others = tracked.filter((file) => !file.startsWith(`${CORE}/`));
        this.planEntryFiles(others);
        this.planTsconfigs(others);
        this.planPackageJson();
        this.scanReferences(others.filter((file) => !this.deletes.includes(file)));
    }

    /** 파일을 보기 전에 프로젝트의 모양만으로 알 수 있는 것. */
    private planProject(): void {
        // `S`(skip-worktree)와 소문자(assume-unchanged)는 `git status` 가 변경을 보여 주지 않는다.
        const hidden = this.git('ls-files', '-v', '-z')
            .split('\0')
            .filter((line) => /^[a-zS] /.test(line) && fs.existsSync(this.at(line.slice(2))))
            .map((line) => line.slice(2));
        if (hidden.length) {
            this.blockers.push(
                `Git is told to ignore changes in these files (skip-worktree or assume-unchanged):\n  ${hidden.join('\n  ')}`,
            );
        }

        const pkg = JSON.parse(readText(this.at('package.json'))) as PackageJson;
        const express = /\d+/.exec(pkg.dependencies?.express ?? '')?.[0];
        if (express && Number(express) < 5) {
            this.blockers.push(
                'This project uses Express 4. Update the framework to 0.2.13 with "kusto update" first ' +
                    'and follow its migration documents (docs/11 to docs/14)',
            );
        }

        const lockfiles = Object.keys(LOCKFILES);
        const top = path.resolve(this.root, this.git('rev-parse', '--show-cdup').trim() || '.');
        const has = (dir: string): boolean =>
            lockfiles.some((file) => fs.existsSync(path.join(dir, file)));
        if (has(this.root)) return;
        for (let dir = this.root; dir !== top && dir !== path.dirname(dir);) {
            dir = path.dirname(dir);
            if (!has(dir)) continue;
            this.blockers.push(
                `The lockfile is in ${dir}, so this is a workspace package. Workspaces are not supported; follow the manual steps in docs/17`,
            );
            return;
        }
    }

    private planCore(files: string[]): void {
        // 프로젝트마다 내용이 다른 생성 파일. 새 방식에서는 `.kusto/generated` 가 대신한다.
        const generated = /^src\/core\/(tmp\/|lib\/types\/generated-[\w-]+\.ts$)/;
        const modified = files.filter((file) => !generated.test(file) && !this.isOriginal(file));
        if (modified.length) {
            this.blockers.push(
                `These files in ${CORE} are not from any framework release, so they are your changes. ` +
                    `Move them out of ${CORE} (or restore the originals) first:\n` +
                    modified.map((file) => `  ${file}`).join('\n'),
            );
        }
        this.deletes.push(...files);

        const ignored = this.list('--others', '--ignored', '--exclude-standard', '--', CORE);
        // 나머지는 git 으로 되살릴 수 없다. 예전 업데이터는 사용자가 고친 파일의 백업도 여기 두었다.
        this.deletes.push(...ignored.filter((file) => generated.test(file)));
        const kept = ignored.filter((file) => !generated.test(file));
        if (kept.length) {
            this.notes.push(
                `Git ignores these files, so they stay. Delete ${CORE} yourself if you do not need them:\n  ${kept.join('\n  ')}`,
            );
        }
    }

    private planEntryFiles(files: string[]): void {
        for (const [file, content] of Object.entries(this.data.files)) {
            if (files.includes(file) && this.isOriginal(file)) {
                const before = readText(this.at(file));
                const eol = before.includes('\r\n') ? '\r\n' : '\n';
                const after = content.replace(/^\uFEFF/, '').replace(/\r?\n/g, eol);
                if (after !== before) this.writes.set(file, after);
            } else {
                const reason = files.includes(file) ? 'was changed by you' : 'was not found';
                this.manual.push(
                    `${file} ${reason}. Your own file needs these lines:\n${keyLines(content)}`,
                );
            }
        }
        for (const file of ['bin/kusto.js', 'tsconfig.core-strict.json']) {
            if (files.includes(file) && this.isOriginal(file)) this.deletes.push(file);
        }
        // 프레임워크 자체를 검사하던 테스트. 도우미 파일은 사용자의 테스트가 쓸 수 있어 남긴다.
        this.deletes.push(
            ...files.filter((file) => /^tests\/.*\.test\.ts$/.test(file) && this.isOriginal(file)),
        );
    }

    private planTsconfigs(files: string[]): void {
        for (const file of files.filter((name) => /^tsconfig[\w.-]*\.json$/.test(name))) {
            if (this.deletes.includes(file)) continue;
            const before = readText(this.at(file));
            const after = rewriteTsconfig(before, this.core.name);
            if (after !== before) this.writes.set(file, after);
        }
        const aliases = this.writes.get('tsconfig.json') ?? readText(this.at('tsconfig.json'));
        const missing = ['@core/*', '@lib/*', '@ext/*'].filter(
            (alias) =>
                !new RegExp(
                    `"${escapeRegExp(alias)}"\\s*:\\s*\\[\\s*"\\./node_modules/${this.core.name}`,
                ).test(aliases),
        );
        if (missing.length) {
            this.manual.push(
                `tsconfig.json: point ${missing.join(', ')} in "paths" to ./node_modules/${this.core.name}`,
            );
        }
    }

    private planPackageJson(): void {
        const pkg = JSON.parse(readText(this.at('package.json'))) as PackageJson;
        const scripts = rewritePackageJson(pkg, this.core.name);
        if (scripts.length) {
            this.manual.push(
                `package.json: these scripts use something that is removed: ${scripts.join(', ')}`,
            );
        }
    }

    /** 남는 파일이 아직 `src/core` 를 가리키는지, 코어만 쓰던 의존성이 있는지 본다. */
    private scanReferences(files: string[]): void {
        const code = files.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
        const text = (file: string): string => this.writes.get(file) ?? readText(this.at(file));
        const sources = code.map((file) => [file, text(file)] as const);

        const imports = sources.filter(([file, source]) =>
            [...source.matchAll(/(?:from|import|require\(|import\()\s*['"](\.[^'"]+)['"]/g)].some(
                ([, target]) => {
                    const resolved = path.posix.join(path.posix.dirname(file), target!);
                    return resolved === CORE || resolved.startsWith(`${CORE}/`);
                },
            ),
        );
        // 직접 고친 진입 파일은 위에서 이미 안내했다.
        const importing = imports
            .map(([file]) => file)
            .filter((file) => !(file in this.data.files));
        if (importing.length) {
            this.manual.push(
                `Import the core by package name (${this.core.name}/...) or alias instead of a relative path in:\n  ` +
                    importing.join('\n  '),
            );
        }

        const mentioned = files.filter(
            (file) =>
                !importing.includes(file) &&
                !(file in this.data.files) &&
                /(\.[cm]?[jt]sx?|\.ya?ml|\.json|ignore|Dockerfile)$/.test(file) &&
                !/(^|\/)package(-lock)?\.json$/.test(file) &&
                (text(file).includes(CORE) || REMOVED.test(text(file))),
        );
        if (mentioned.length) {
            this.notes.push(
                `These files mention ${CORE} or a removed script. CI workflows among them fail until you fix or delete them:\n  ${mentioned.join('\n  ')}`,
            );
        }

        const pkg = JSON.parse(readText(this.at('package.json'))) as PackageJson;
        const viaCore = new Set([...Object.keys(this.core.dependencies), ...NO_LONGER_USED]);
        const unused = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(
            (name) => {
                if (!viaCore.has(name)) return false;
                const imported = escapeRegExp(name.replace(/^@types\//, ''));
                const pattern = new RegExp(`['"]${imported}(/[^'"]*)?['"]`);
                return !sources.some(([, source]) => pattern.test(source));
            },
        );
        if (unused.length) {
            this.notes.push(
                `Only the core used these dependencies. Remove them if you do not need them:\n  ${unused.join(' ')}`,
            );
        }
    }

    print(): void {
        const section = (title: string, lines: string[]): void => {
            if (lines.length) console.log(`\n${title}\n${lines.map((l) => `- ${l}`).join('\n')}`);
        };
        const count = (prefix: string): number =>
            this.deletes.filter((file) => file.startsWith(prefix)).length;
        const deletes = [`${CORE} (${count(`${CORE}/`)} files)`];
        if (count('tests/')) {
            deletes.push(`tests: ${count('tests/')} unmodified tests of the framework itself`);
        }
        deletes.push(...this.deletes.filter((file) => !/^(src\/core|tests)\//.test(file)));
        section('Install', [`${this.core.name}`]);
        section('Change', ['package.json (scripts, bin, _moduleAliases)', ...this.writes.keys()]);
        section('Delete', deletes);
        section('You need to do', this.manual);
        section('Notes', this.notes);
        section('Cannot migrate yet', this.blockers);
    }

    /** 설치를 뺀 모든 파일 변경. */
    writeFiles(): void {
        const file = this.at('package.json');
        const original = readText(file);
        const pkg = JSON.parse(original) as PackageJson;
        rewritePackageJson(pkg, this.core.name);
        fs.writeFileSync(file, formatJson(original, pkg));
        for (const [name, content] of this.writes) fs.writeFileSync(this.at(name), content);
        for (const name of this.deletes) fs.rmSync(this.at(name), { force: true });
        for (const folder of [CORE, 'tests', 'bin']) removeEmptyFolders(this.at(folder));
    }
}

/** 새 진입 파일에서 전환과 관계있는 줄. */
function keyLines(content: string): string {
    return content
        .split(/\r?\n/)
        .filter((line) => /@expressjs-kusto|\.kusto\//.test(line) && !/^\s*\/\//.test(line))
        .map((line) => `    ${line.trim()}`)
        .join('\n');
}

function removeEmptyFolders(folder: string): void {
    if (!fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory()) removeEmptyFolders(path.join(folder, entry.name));
    }
    if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
}

type PackageManager = 'npm' | 'pnpm' | 'yarn';

const LOCKFILES: Record<string, PackageManager> = {
    'pnpm-lock.yaml': 'pnpm',
    'yarn.lock': 'yarn',
    'package-lock.json': 'npm',
};

function detectPackageManager(root: string): PackageManager {
    const lockfile = Object.keys(LOCKFILES).find((file) => fs.existsSync(path.join(root, file)));
    return lockfile ? LOCKFILES[lockfile]! : 'npm';
}

/** `--core` 값을 설치 인자로 바꾼다. 버전이나 태그만 적으면 npm 은 그것을 다른 패키지의 이름으로 읽는다. */
export function packageSpec(core: { name: string; version: string }, value?: string): string {
    if (!value) return `${core.name}@${core.version}`;
    const spec =
        /^[\w.^~-]+$/.test(value) && !value.endsWith('.tgz') ? `${core.name}@${value}` : value;
    const allowed = spec.startsWith(`${core.name}@`) || spec.endsWith('.tgz');
    // Windows 에서는 셸을 거친다. 따옴표를 벗어나거나 변수를 펼치는 문자와 옵션을 막는다.
    if (!allowed || !/^[\p{L}\p{N}@./~][\p{L}\p{N}@.:/\\~^+ ()_-]*$/u.test(spec)) {
        throw new Error(`Invalid package: ${value}`);
    }
    return spec;
}

function runPackageManager(root: string, manager: PackageManager, args: string[]): void {
    console.log(`\n> ${manager} ${args.join(' ')}`);
    // Windows 의 npm·pnpm·yarn 은 .cmd 라 셸이 필요하다. 인자는 고정된 말과 검사한 패키지 이름뿐이다.
    const windows = process.platform === 'win32';
    const options = { cwd: root, stdio: 'inherit' } as const;
    const result = windows
        ? spawnSync([manager, ...args.map((arg) => `"${arg}"`)].join(' '), {
              ...options,
              shell: true,
          })
        : spawnSync(manager, args, options);
    if (result.status !== 0) throw new Error(`${manager} ${args.join(' ')} failed`);
}

/** 옮기면 0, 옮길 수 없거나 사용자가 마저 해야 하면 1. */
export function runMigrate(root: string, coreDir: string, options: MigrateOptions): number {
    const core = JSON.parse(readText(path.join(coreDir, 'package.json'))) as CorePackage;
    const data = JSON.parse(readText(path.join(coreDir, 'migration.json'))) as MigrationData;
    if (
        !['package.json', 'tsconfig.json', `${CORE}/index.ts`].every((file) =>
            fs.existsSync(path.join(root, file)),
        )
    ) {
        throw new Error(`Run this in the root of a project that has the framework in ${CORE}.`);
    }
    const spec = packageSpec(core, options.core);

    const migration = new Migration(root, core, data);
    migration.plan();
    migration.print();
    if (migration.blockers.length) {
        console.log('\nNothing was changed.');
        return 1;
    }
    if (!options.apply) {
        console.log('\nNothing was changed. Run again with --apply to migrate.');
        return 0;
    }

    const manager = detectPackageManager(root);
    const undo = `To undo, run these two commands:\n  git restore .\n  ${manager} install`;
    try {
        // 설치가 실패하면 코어는 그대로다. 그래서 파일을 고치기 전에 한다.
        runPackageManager(root, manager, [manager === 'npm' ? 'install' : 'add', spec]);
        const installed = migration.at(`node_modules/${core.name}/package.json`);
        if (!fs.existsSync(installed)) {
            throw new Error(`${core.name} was not installed in node_modules of this project`);
        }
        migration.writeFiles();
        if (migration.manual.length) {
            console.log(
                `\nFiles are migrated. Finish "You need to do" above, then run: ${manager} run build\n${undo}`,
            );
            return 1;
        }
        const { scripts } = JSON.parse(readText(migration.at('package.json'))) as PackageJson;
        // build 가 먼저다. 타입 검사에 필요한 Prisma 클라이언트와 `.kusto/generated` 를 만든다.
        for (const name of ['build', 'typecheck']) {
            if (scripts?.[name]) runPackageManager(root, manager, ['run', name]);
        }
    } catch (error) {
        console.error(`\nThe migration did not finish. ${undo}`);
        throw error;
    }
    console.log(
        `\nMigrated to ${core.name}. Start the server, review with git diff, then commit.\n${undo}`,
    );
    return 0;
}
