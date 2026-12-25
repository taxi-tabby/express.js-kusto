/**
 * `src/core` 를 npm 패키지 `@expressjs-kusto/core` 로 만든다.
 *
 *   node packages/core/build.js [출력 폴더] [버전]     (기본: .kusto/package, 루트 package.json 의 버전)
 *
 * 컴파일한 파일을 `src/core` 와 같은 구조로 패키지 최상위에 둔다. 그래서 프로젝트의 별칭은 앞부분만
 * 바꾸면 되고(`@lib/*` → `node_modules/@expressjs-kusto/core/lib/*`), `exports` 를 읽지 않는 모듈
 * 해석(`module: commonjs` 의 기본값)에서도 하위 경로를 찾는다.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { builtinModules } = require('module');
const ts = require('typescript');
const {
    DEPENDENCIES,
    EXTRA_RANGES,
    PEERS,
    OPTIONAL_PEERS,
    PUBLIC_PATHS,
    UNPACKAGED,
} = require('./manifest');

const NAME = '@expressjs-kusto/core';
const ROOT = path.resolve(__dirname, '../..');
const CORE = path.join(ROOT, 'src/core');
const rootPackage = require(path.join(ROOT, 'package.json'));

/** 코어 자신의 별칭 → `src/core` 안의 위치. 배포물에서는 모두 상대 경로가 된다. */
const ALIASES = { '@core/': '', '@lib/': 'lib/', '@ext/': 'external/' };

function build(outDir, version = rootPackage.version) {
    checkVersion(version);
    assertReplaceable(outDir);
    fs.rmSync(outDir, { recursive: true, force: true });
    const files = compile(outDir);
    const used = new Set();
    for (const file of files) rewriteImports(file, outDir, used);
    copyScripts(outDir);
    fs.writeFileSync(path.join(outDir, 'migration.json'), JSON.stringify(migrationData()));
    checkDependencies(used);
    checkPublicPaths(outDir);
    fs.writeFileSync(
        path.join(outDir, 'package.json'),
        JSON.stringify(manifest(version), null, 4) + '\n',
    );
    fs.copyFileSync(path.join(__dirname, 'README.md'), path.join(outDir, 'README.md'));
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(outDir, 'LICENSE'));
}

/**
 * 시험판(`0.3.0-beta.1`)은 zip 배포와 따로 낼 수 있다. 루트 버전을 바꾸면 zip 도 배포되기 때문이다.
 * 정식 버전은 zip 과 같아야 한다.
 */
function checkVersion(version) {
    if (!/^\d+\.\d+\.\d+(-beta\.\d+)?$/.test(version)) {
        throw new Error(`Invalid version '${version}': use 1.2.3 or 1.2.3-beta.4`);
    }
    if (!version.includes('-') && version !== rootPackage.version) {
        throw new Error(`${version} is not the version in package.json (${rootPackage.version})`);
    }
}

/** 비어 있거나 예전에 만든 패키지일 때만 지운다. 경로를 잘못 적으면 소스를 지울 수 있다. */
function assertReplaceable(outDir) {
    if (!fs.existsSync(outDir) || fs.readdirSync(outDir).length === 0) return;
    const file = path.join(outDir, 'package.json');
    const name = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).name;
    if (name !== NAME) throw new Error(`Refusing to replace ${outDir}: not a built ${NAME}`);
}

function compile(outDir) {
    const config = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile).config;
    // include 에 `.kusto/generated` 가 없어야 한다. 있으면 이 저장소의 모듈·DB 이름이 `.d.ts` 에 박힌다.
    const parsed = ts.parseJsonConfigFileContent(
        {
            ...config,
            compilerOptions: {
                ...config.compilerOptions,
                rootDir: 'src/core',
                outDir,
                declaration: true,
                sourceMap: true,
                inlineSources: true,
                noEmitOnError: true,
            },
            include: ['src/core/**/*.ts'],
            exclude: UNPACKAGED.map((entry) => `src/core/${entry}`),
        },
        ts.sys,
        ROOT,
    );
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    // 뺀 파일을 다른 파일이 import 하면 컴파일에 다시 딸려 온다.
    const leaked = program
        .getSourceFiles()
        .map((source) => path.relative(CORE, source.fileName).replace(/\\/g, '/'))
        .filter((file) =>
            UNPACKAGED.some((entry) => file === entry || file.startsWith(`${entry}/`)),
        );
    if (leaked.length) throw new Error(`Packaged files import unpackaged ones: ${leaked}`);

    const written = [];
    const result = program.emit(undefined, (file, text) => {
        // 소스맵의 원본 위치는 빌드한 PC 의 경로다. 원본은 맵 안에 있으므로 옆 파일 이름으로 바꾼다.
        ts.sys.writeFile(file, file.endsWith('.js.map') ? withLocalSource(file, text) : text);
        if (/\.(js|d\.ts)$/.test(file)) written.push(file);
    });
    const errors = [...ts.getPreEmitDiagnostics(program), ...result.diagnostics];
    if (errors.length) {
        throw new Error(
            ts.formatDiagnostics(errors, {
                getCanonicalFileName: (name) => name,
                getCurrentDirectory: () => ROOT,
                getNewLine: () => '\n',
            }),
        );
    }
    return written;
}

function withLocalSource(file, text) {
    const name = path.basename(file).replace(/\.js\.map$/, '.ts');
    return JSON.stringify({ ...JSON.parse(text), sources: [name] });
}

/** 별칭 import 를 상대 경로로 바꾸고, 바깥 패키지 이름을 `used` 에 모은다. */
function rewriteImports(file, outDir, used) {
    let text = fs.readFileSync(file, 'utf8');
    const info = ts.preProcessFile(text, true, true);
    if (info.ambientExternalModules?.length) {
        throw new Error(`${file}: 'declare module' is not rewritten`);
    }
    // 뒤에서부터 바꿔야 앞의 위치가 밀리지 않는다.
    for (const { fileName, pos } of info.importedFiles.sort((a, b) => b.pos - a.pos)) {
        const alias = Object.keys(ALIASES).find((prefix) => fileName.startsWith(prefix));
        if (!alias) {
            if (!fileName.startsWith('.')) used.add(requiredPackage(fileName, file));
            continue;
        }
        const target = path.join(outDir, ALIASES[alias], fileName.slice(alias.length));
        let relative = path.relative(path.dirname(file), target).replace(/\\/g, '/');
        if (!relative.startsWith('.')) relative = `./${relative}`;
        // `pos` 는 여는 따옴표의 위치다.
        const end = pos + 1 + fileName.length;
        if (text.slice(pos + 1, end) !== fileName)
            throw new Error(`${file}: cannot rewrite ${fileName}`);
        text = text.slice(0, pos + 1) + relative + text.slice(end);
    }
    fs.writeFileSync(file, text);
}

/** 이 import 에 필요한 패키지. 타입 선언에서 쓰면 `@types/…` 가 있는 것은 그쪽이 필요하다. */
function requiredPackage(specifier, file) {
    const name = specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/');
    const types = `@types/${name}`;
    const isDeclaration = file.endsWith('.d.ts') && !builtinModules.includes(name);
    return isDeclaration && fs.existsSync(path.join(ROOT, 'node_modules', types)) ? types : name;
}

/** 생성기는 원래 JS 다. `ensureGenerated` 가 옆에서 실행한다. */
function copyScripts(outDir) {
    for (const name of fs.readdirSync(path.join(CORE, 'scripts'))) {
        if (!name.endsWith('.js')) continue;
        fs.copyFileSync(path.join(CORE, 'scripts', name), path.join(outDir, 'scripts', name));
    }
}

/** 배포물이 import 하는 패키지는 모두 선언돼 있어야 한다(pnpm 은 선언하지 않은 것을 찾지 못한다). */
function checkDependencies(used) {
    const declared = new Set([...DEPENDENCIES, ...PEERS, ...Object.keys(OPTIONAL_PEERS)]);
    const missing = [...used].filter(
        (name) =>
            !name.startsWith('node:') && !builtinModules.includes(name) && !declared.has(name),
    );
    if (missing.length) throw new Error(`Undeclared packages are imported: ${missing.join(', ')}`);
}

/**
 * `kusto migrate` 가 쓰는 자료(`src/core/cli/migrate.ts` 의 MigrationData). 배포한 적 있는 내용은 모두 git 기록에
 * 있으므로, 거기 없는 파일은 사용자가 고친 것이다.
 */
function migrationData() {
    const git = (args, input) =>
        execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, input });
    if (git(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
        throw new Error('The full git history is required (git fetch --unshallow)');
    }
    const owned = ['src/core', 'tests', 'bin/kusto.js', 'tsconfig.core-strict.json'];
    const replaced = ['src/index.ts', 'webpack.config.js'];
    const paths = [...owned, ...replaced];
    const objects = git(['rev-list', '--objects', '--full-history', 'HEAD', '--', ...paths]);
    // 커밋하지 않은 지금 내용도 넣어야 배포 전에 시험할 수 있다.
    const current = git(['ls-files', '-z', '--', ...paths])
        .split('\0')
        .filter((file) => file && fs.existsSync(path.join(ROOT, file)));
    const hashes = git(['hash-object', '--stdin-paths'], current.join('\n')).split('\n');
    const blobs = objects
        .split('\n')
        .filter((line) => line.includes(' '))
        .concat(hashes.filter(Boolean))
        .map((line) => line.slice(0, 12));
    const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
    return {
        blobs: [...new Set(blobs)].sort(),
        files: {
            'src/index.ts': packagedEntry(read('src/index.ts')),
            'webpack.config.js': read('webpack.config.js'),
        },
    };
}

/** 이 저장소의 `src/index.ts` 를 설치된 코어를 쓰도록 바꾼 것. */
const packagedEntry = (source) => source.replace(/(['"])\.\/core(?=[/'"])/g, `$1${NAME}`);

function checkPublicPaths(outDir) {
    for (const name of PUBLIC_PATHS) {
        for (const extension of ['.js', '.d.ts']) {
            if (!fs.existsSync(path.join(outDir, name + extension))) {
                throw new Error(`Public path '${name}' has no ${extension} file`);
            }
        }
    }
}

function manifest(version = rootPackage.version) {
    const range = (name) => {
        const found =
            EXTRA_RANGES[name] ??
            rootPackage.dependencies[name] ??
            rootPackage.devDependencies[name];
        if (!found) throw new Error(`'${name}' has no version in the root package.json`);
        return found;
    };
    const ranges = (names) => Object.fromEntries(names.map((name) => [name, range(name)]));
    const optional = Object.keys(OPTIONAL_PEERS);
    const entry = (file) => ({ types: `./${file}.d.ts`, default: `./${file}.js` });
    return {
        name: NAME,
        version,
        description: 'Express.js-Kusto framework core',
        license: rootPackage.license,
        repository: {
            type: 'git',
            url: 'git+https://github.com/taxi-tabby/express.js-kusto.git',
            directory: 'packages/core',
        },
        engines: rootPackage.engines,
        publishConfig: { access: 'public' },
        main: './index.js',
        types: './index.d.ts',
        bin: { kusto: 'cli/kusto.js' },
        exports: {
            '.': entry('index'),
            ...Object.fromEntries(
                PUBLIC_PATHS.filter((name) => name !== 'index').map((name) => [
                    `./${name}`,
                    entry(name),
                ]),
            ),
            './package.json': './package.json',
        },
        dependencies: ranges(DEPENDENCIES),
        peerDependencies: {
            ...ranges(PEERS),
            ...Object.fromEntries(optional.map((name) => [name, range(OPTIONAL_PEERS[name])])),
        },
        peerDependenciesMeta: Object.fromEntries(
            optional.map((name) => [name, { optional: true }]),
        ),
    };
}

module.exports = { build, manifest, packagedEntry };

if (require.main === module) {
    const outDir = path.resolve(process.argv[2] ?? path.join(ROOT, '.kusto/package'));
    build(outDir, process.argv[3]);
    console.log(outDir);
}
