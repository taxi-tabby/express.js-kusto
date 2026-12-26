import * as fs from 'node:fs';
import * as path from 'node:path';
import type webpack from 'webpack';
import { cleanUp, projectRoot, runWebpack, workDir, writeFiles } from './_bundle';

afterAll(cleanUp);

/** 설정 파일을 그대로 가진 작은 프로젝트를 빌드하고 `dist` 를 돌려준다. */
async function build(name: string, files: Record<string, string>): Promise<string> {
    const root = path.join(workDir, name);
    writeFiles(root, { 'tsconfig.json': '{}', 'src/main.js': '', ...files });
    fs.copyFileSync(
        path.join(projectRoot, 'webpack.config.js'),
        path.join(root, 'webpack.config.js'),
    );
    const config = require(path.join(root, 'webpack.config.js'))({}, { mode: 'production' });
    await runWebpack({
        ...(config as webpack.Configuration),
        context: root,
        entry: path.join(root, 'src/main.js'),
    });
    return path.join(root, 'dist');
}

const filesIn = (dir: string): string[] =>
    fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
        .map((file) => file.replace(/\\/g, '/'))
        .sort();

it('번들 밖에서 읽는 파일만 dist 로 복사한다', async () => {
    const dist = await build('assets', {
        'public/robots.txt': 'x',
        'src/app/views/pages/index.ejs': '<p>',
        'src/app/db/shop/schema.prisma': 'model A {}',
        'src/app/db/shop/client/index.js': 'exports.answer   =   42;',
        'src/app/db/shop/client/runtime/library.js': '1',
        'src/app/db/shop/client/node_modules/x/index.js': '1',
        'src/app/db/shop/migrations/1/migration.sql': 'SELECT 1',
        'src/app/db/shop/seed.ts': 'export {}',
    });
    expect(filesIn(dist)).toEqual([
        'public/robots.txt',
        'server.js',
        'src/app/db/shop/client/index.js',
        'src/app/db/shop/client/runtime/library.js',
        'src/app/db/shop/schema.prisma',
        'views/pages/index.ejs',
    ]);
});

it('DB 가 없는 서비스도 빌드된다', async () => {
    const dist = await build('no-db', { 'public/a': '', 'src/app/views/a.ejs': '' });
    expect(filesIn(dist)).toEqual(['public/a', 'server.js', 'views/a.ejs']);
});

it('설치된 패키지는 번들 밖에 두고, 코어와 최상위에 없는 패키지는 번들에 넣는다', async () => {
    const pkg = (marker: string) => `module.exports = '${marker}';`;
    const dist = await build('externals', {
        'public/a': '',
        'src/app/views/a.ejs': '',
        'src/main.js': `console.log(require('plain/sub'), require('@scope/a'), require('@expressjs-kusto/core/x'), require('fs').sep, require('nested'));`,
        'node_modules/plain/sub.js': pkg('PLAIN'),
        'node_modules/@scope/a/index.js': pkg('SCOPED'),
        'node_modules/@expressjs-kusto/core/x.js': pkg('CORE'),
        'src/node_modules/nested/index.js': pkg('NESTED'),
    });
    const bundle = fs.readFileSync(path.join(dist, 'server.js'), 'utf8');
    expect(bundle).toContain('require("plain/sub")');
    expect(bundle).toContain('require("@scope/a")');
    expect(bundle).toContain('CORE');
    expect(bundle).toContain('NESTED');
    expect(bundle).not.toMatch(/PLAIN|SCOPED/);
});
