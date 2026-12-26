/**
 * `create-kusto-app` 이 받는 새 프로젝트를 만든다. 코어를 복사하지 않고 npm 패키지로 설치하는 프로젝트다.
 *
 *   node packages/template/build.js <출력 폴더> [빌드한 코어 패키지 폴더]     (기본: .kusto/package)
 *
 * 이 저장소의 앱 파일을 `kusto migrate` 와 같은 규칙으로 바꾸고, 프레임워크를 개발할 때만 쓰는 것을 뺀다.
 * 그대로 쓸 수 없는 파일은 `files/` 의 것을 쓴다. git 이 추적하는 파일만 들어간다.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const FILES = path.join(__dirname, 'files');

const COPIED = [
    '.editorconfig',
    '.env.template',
    '.gitignore',
    '.prettierignore',
    '.prettierrc.json',
    '.vscode',
    'Dockerfile',
    'prisma.config.ts',
    'public',
    'src/app',
    'src/index.ts',
    'tsconfig.json',
    'tsconfig.test.json',
    'tsconfig.webpack.json',
    'webpack.config.js',
];

/** 루트 `package.json` 의 의존성 가운데 앱의 것. 나머지는 코어가 데려오거나 프레임워크의 테스트만 쓴다. */
const DEPENDENCIES = new Set([
    '@prisma/adapter-pg',
    '@prisma/client',
    'express',
    // 개발 도구
    '@eslint/js',
    '@types/express',
    '@types/jest',
    '@types/node',
    '@types/supertest',
    'eslint',
    'eslint-config-prettier',
    'globals',
    'jest',
    'prettier',
    'prisma',
    'supertest',
    'ts-jest',
    'ts-loader',
    'ts-node',
    'typescript',
    'typescript-eslint',
    'webpack',
    'webpack-cli',
]);

/** `--react` 를 고르지 않으면 `create-kusto-app` 이 지운다. 이 저장소는 쓰지 않아 루트에는 없다. */
const REACT_DEPENDENCIES = {
    '@expressjs-kusto/react': '^0.9.0',
    'lucide-react': '^1.21.0',
    react: '^19.2.7',
    'react-dom': '^19.2.7',
    'react-router-dom': '^7.18.8',
};

/** 프레임워크의 테스트 폴더를 고르는 스크립트. */
const OMITTED_SCRIPTS = ['test:ci:serial', 'test:unit', 'test:integration', 'test:cli'];

function build(outDir, packageDir) {
    if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
        throw new Error(`${outDir} is not empty`);
    }
    const core = readJson(path.join(packageDir, 'package.json'));
    const migration = readJson(path.join(packageDir, 'migration.json'));
    const { rewritePackageJson, rewriteTsconfig } = require(
        path.resolve(packageDir, 'cli/migrate.js'),
    );
    const write = (file, content) => {
        const target = path.join(outDir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    };

    for (const file of trackedFiles(COPIED)) {
        const source = path.join(ROOT, file);
        // 글자가 아닌 파일이 섞일 수 있는 곳은 그대로 복사한다.
        if (file.startsWith('public/')) write(file, fs.readFileSync(source));
        else if (migration.files[file]) write(file, migration.files[file]);
        else if (/^tsconfig.*\.json$/.test(file))
            write(file, rewriteTsconfig(read(source), core.name));
        else if (file === '.gitignore') write(file, withoutCoreTmp(read(source)));
        else write(file, read(source));
    }
    for (const file of fs.readdirSync(FILES)) write(file, read(path.join(FILES, file)));

    const pkg = readJson(path.join(ROOT, 'package.json'));
    write('package.json', JSON.stringify(manifest(pkg, core, rewritePackageJson), null, 4) + '\n');
    checkReferences(outDir);
}

const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const readJson = (file) => JSON.parse(read(file));

function trackedFiles(paths) {
    for (const file of paths) {
        if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`${file} does not exist`);
    }
    return execFileSync('git', ['ls-files', '-z', '--', ...paths], { cwd: ROOT, encoding: 'utf8' })
        .split('\0')
        .filter((file) => file && fs.existsSync(path.join(ROOT, file)));
}

function withoutCoreTmp(text) {
    const result = text.replace('# Temporary build files\nsrc/core/tmp/\n\n', '');
    if (result === text) throw new Error('.gitignore changed. Update withoutCoreTmp()');
    return result;
}

function manifest(root, core, rewritePackageJson) {
    const missing = [...DEPENDENCIES].filter(
        (name) => !root.dependencies[name] && !root.devDependencies[name],
    );
    if (missing.length) throw new Error(`Not in the root package.json: ${missing.join(', ')}`);
    const pick = (ranges) =>
        Object.fromEntries(Object.entries(ranges).filter(([name]) => DEPENDENCIES.has(name)));

    // zip 업데이터의 하위 패키지. 새 프로젝트에는 업데이터가 없다.
    const { 'archiver-utils': _updater, ...overrides } = root.overrides;
    const pkg = {
        name: 'kusto-app',
        version: '0.1.0',
        private: true,
        scripts: { ...root.scripts },
        engines: root.engines,
        dependencies: {
            [core.name]: `^${core.version}`,
            ...REACT_DEPENDENCIES,
            ...pick(root.dependencies),
        },
        devDependencies: pick(root.devDependencies),
        overrides,
        _moduleAliases: { ...root._moduleAliases },
    };
    const broken = rewritePackageJson(pkg, core.name);
    if (broken.length) throw new Error(`These scripts still use the core: ${broken.join(', ')}`);
    for (const name of OMITTED_SCRIPTS) delete pkg.scripts[name];
    // 생성된 타입은 Prisma 클라이언트를 import 한다. 새로 받은 프로젝트에는 둘 다 없다.
    pkg.scripts.pretypecheck = 'npm run db -- generate --all && npm run generate';
    // 새 프로젝트에는 아직 테스트가 없다.
    for (const name of ['test', 'test:coverage', 'test:ci']) {
        pkg.scripts[name] = pkg.scripts[name].replace(/^jest/, 'jest --passWithNoTests');
    }
    return pkg;
}

/** 새 프로젝트에는 `src/core` 도 이 저장소의 문서도 없다. */
function checkReferences(outDir) {
    const broken = fs
        .readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .filter((file) => /src\/core|updater:|(?<!main\/)\bdocs\/\d/.test(read(file)));
    if (broken.length) {
        throw new Error(
            `These files refer to something new projects do not have:\n${broken.join('\n')}`,
        );
    }
}

module.exports = { build };

if (require.main === module) {
    const [outDir, packageDir = path.join(ROOT, '.kusto/package')] = process.argv.slice(2);
    if (!outDir) throw new Error('Usage: node packages/template/build.js <outDir> [packageDir]');
    build(path.resolve(outDir), path.resolve(packageDir));
    console.log(`Created ${path.resolve(outDir)}`);
}
