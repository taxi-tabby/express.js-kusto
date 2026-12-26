/**
 * `kusto release` — 이 저장소의 버전, 산출물, 배포를 다루는 명령.
 *
 * `src/core/cli/kusto.ts` 가 이 파일이 있을 때만 싣는다. `packages/` 는 zip 업데이트에도 npm 패키지에도 들어가지
 * 않으므로 프레임워크를 쓰는 프로젝트에는 이 명령이 없다.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');

const ROOT = path.resolve(__dirname, '../..');
const OUT = path.join(ROOT, '.kusto/release');
const NAME = '@expressjs-kusto/core';
const REPOSITORY = 'taxi-tabby/express.js-kusto';
const WORKFLOW = 'npm-publish.yml';
const TARGETS = ['package', 'template', 'zip'];
const TESTS = ['package', 'template', 'migrate'];
const MANAGERS = ['npm', 'pnpm', 'yarn'];
const STABLE = /^\d+\.\d+\.\d+$/;
const BETA = /^\d+\.\d+\.\d+-beta\.\d+$/;

const currentVersion = () =>
    JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** 올릴 버전. 시험판은 루트 버전을 바꾸지 않고 `release publish` 로 낸다. */
function nextVersion(current, bump) {
    const [major, minor, patch] = current.split('.').map(Number);
    if (bump === 'major') return `${major + 1}.0.0`;
    if (bump === 'minor') return `${major}.${minor + 1}.0`;
    if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
    if (!STABLE.test(bump)) {
        throw new Error(`Invalid version '${bump}': use patch, minor, major or 1.2.3`);
    }
    const parts = bump.split('.').map(Number);
    const at = parts.findIndex((part, i) => part !== [major, minor, patch][i]);
    if (at < 0 || parts[at] < [major, minor, patch][at]) {
        throw new Error(`${bump} is not newer than ${current}`);
    }
    return bump;
}

/** 고른 이름이 없으면 `all`, 있으면 정해진 순서대로. */
function select(names, allowed, all = allowed) {
    const unknown = names.filter((name) => !allowed.includes(name));
    if (unknown.length) {
        throw new Error(`Unknown: ${unknown.join(', ')}. Choose from ${allowed.join(', ')}`);
    }
    return names.length ? allowed.filter((name) => names.includes(name)) : all;
}

/** 출력을 그대로 보여 주며 실행한다. Windows 의 npm 은 `.cmd` 라 셸이 필요하다(인자에 공백을 쓰지 않는다). */
function run(command, args) {
    const windows = process.platform === 'win32' && command === 'npm';
    const result = windows
        ? spawnSync('cmd', ['/c', command, ...args], { cwd: ROOT, stdio: 'inherit' })
        : spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
    if (result.error?.code === 'ENOENT') throw new Error(`'${command}' is not installed`);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}

/** 예전에 만든 같은 종류의 파일을 지운다. 버전이나 시각이 이름에 있어 덮어쓰이지 않는다. */
function removeOld(pattern) {
    if (!fs.existsSync(OUT)) return;
    for (const file of fs.readdirSync(OUT)) {
        if (pattern.test(file)) fs.rmSync(path.join(OUT, file));
    }
}

async function build(names, version = currentVersion()) {
    const targets = select(names, TARGETS);
    const { build: buildPackage } = require('../core/build');
    const packageDir = path.join(OUT, 'package');
    const made = [];

    // 템플릿은 빌드한 패키지로 만든다.
    if (targets.includes('package') || targets.includes('template')) {
        buildPackage(packageDir, version);
    }
    if (targets.includes('package')) {
        removeOld(/^expressjs-kusto-core-.*\.tgz$/);
        const destination = ['--pack-destination', '.kusto/release'];
        run('npm', ['pack', './.kusto/release/package', '--silent', ...destination]);
        made.push(`expressjs-kusto-core-${version}.tgz`);
    }
    if (targets.includes('template')) {
        const templateDir = path.join(OUT, 'template');
        fs.rmSync(templateDir, { recursive: true, force: true });
        require('../template/build').build(templateDir, packageDir);
        made.push('template/');
    }
    if (targets.includes('zip')) {
        if (!STABLE.test(version)) throw new Error('The zip update has no beta versions');
        removeOld(/^update-package-.*\.zip$/);
        const { generateAndCompress } = require('../../src/core/updater/generate');
        made.push(path.basename(await generateAndCompress(OUT)));
    }
    console.log(`\nCreated in ${OUT}:\n${made.map((file) => `  ${file}`).join('\n')}`);
}

/** 만든 것을 저장소 밖의 새 프로젝트에 설치해 써 본다. CI 와 같은 스크립트다. */
function test(names, manager) {
    if (!MANAGERS.includes(manager)) throw new Error(`--pm must be ${MANAGERS.join(', ')}`);
    const tests = select(names, TESTS, ['package', 'template']);
    if (tests.includes('package') && manager === 'yarn') {
        throw new Error('The package test supports npm and pnpm. For yarn: release test template');
    }
    const scripts = {
        package: ['packages/core/smoke.js', manager],
        template: ['packages/core/smoke-migrate.js', '--template', `--${manager}`],
        migrate: ['packages/core/smoke-migrate.js', 'HEAD', `--${manager}`],
    };
    for (const name of tests) {
        console.log(`\n== ${name} (${manager})`);
        run(process.execPath, scripts[name]);
    }
}

function setVersion(bump) {
    const current = currentVersion();
    const next = nextVersion(current, bump);
    run('npm', ['version', next, '--no-git-tag-version', '--ignore-scripts']);
    console.log(
        `\n${current} -> ${next} (package.json, package-lock.json)\n` +
            'Commit it and open a pull request. Merging the pull request publishes ' +
            'the GitHub release, npm and the template branch.',
    );
}

async function getJson(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`${response.status}`);
    return response.json();
}

async function status() {
    const registry = 'https://registry.npmjs.org';
    const tags = getJson(`${registry}/-/package/${NAME}/dist-tags`);
    const template = (branch) =>
        getJson(`https://raw.githubusercontent.com/${REPOSITORY}/${branch}/package.json`).then(
            (pkg) => pkg.dependencies[NAME],
        );
    const rows = {
        'package.json': currentVersion(),
        'GitHub release': getJson(
            `https://api.github.com/repos/${REPOSITORY}/releases?per_page=1`,
        ).then(([release]) => release?.tag_name.replace('framework-v', '')),
        'npm latest': tags.then((found) => found.latest),
        'npm beta': tags.then((found) => found.beta),
        'template branch': template('template'),
        'template-beta branch': template('template-beta'),
    };
    const values = await Promise.allSettled(Object.values(rows));
    Object.keys(rows).forEach((label, i) => {
        const { value, reason } = values[i];
        console.log(`${label.padEnd(22)}${reason ? `(${reason.message})` : (value ?? '-')}`);
    });
    if (values.some(({ reason }) => reason)) process.exitCode = 1;
}

/** npm 배포 워크플로를 실행한다. 이 컴퓨터에서 직접 배포하지 않는다. */
async function publish(version, { yes }) {
    if (!STABLE.test(version) && !BETA.test(version)) {
        throw new Error(`Invalid version '${version}': use 1.2.3-beta.4 or 1.2.3`);
    }
    const kind = BETA.test(version) ? 'beta' : 'latest';
    console.log(
        `This publishes ${NAME}@${version} (${kind}) from the main branch on GitHub.\n` +
            'A published version number can never be used again.',
    );
    if (!yes) {
        if (!process.stdin.isTTY) throw new Error('Not published. Confirm with --yes');
        const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await prompt.question(`Type ${version} to continue: `);
        prompt.close();
        if (answer.trim() !== version) throw new Error('Not published');
    }
    const target = ['--repo', REPOSITORY, '--ref', 'main'];
    run('gh', ['workflow', 'run', WORKFLOW, ...target, '-f', `version=${version}`]);
    console.log(`Started: https://github.com/${REPOSITORY}/actions/workflows/${WORKFLOW}`);
}

/** `Command` 는 `kusto` 가 쓰는 commander 의 것이다. */
function releaseCommand(Command) {
    const release = new Command('release').description(
        'Versions, build outputs and publishing of the framework (this repository only)',
    );
    release
        .command('status')
        .description('Show the version in package.json, on GitHub, on npm and in the templates')
        .action(status);
    release
        .command('version')
        .description('Set the next version in package.json and package-lock.json')
        .argument('<version>', 'patch, minor, major or 1.2.3')
        .action(setVersion);
    release
        .command('build')
        .description('Build into .kusto/release without publishing')
        .argument('[targets...]', `${TARGETS.join(', ')} (default: all)`)
        .option('--as <version>', 'Build a beta, such as 1.2.3-beta.4 (not for zip)')
        .action((targets, options) => build(targets, options.as));
    release
        .command('test')
        .description('Install the build in a new project and use it, as CI does')
        .argument('[tests...]', `${TESTS.join(', ')} (default: package, template)`)
        .option('--pm <name>', `Package manager: ${MANAGERS.join(', ')}`, 'npm')
        .action((tests, options) => test(tests, options.pm));
    release
        .command('publish')
        .description('Start the npm publish workflow, for betas or to retry a stable version')
        .argument('<version>', '1.2.3-beta.4, or 1.2.3 as in package.json on main')
        .option('-y, --yes', 'Skip the confirmation')
        .action(publish);
    return release;
}

module.exports = { nextVersion, releaseCommand, select };
