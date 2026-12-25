import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { bundle, cleanUp, projectRoot, run, workDir, writeFiles } from './_bundle';

/**
 * 같은 라우트 폴더를 소스로 올렸을 때와 운영 번들로 올렸을 때의 답이 같아야 한다.
 * 번들 쪽은 실제 `generate-routes-map.js` 가 만든 맵을 쓴다.
 */
const route = (text: string): string => `
    exports.__esModule = true;
    const router = require('express').Router();
    router.get('/', (req, res) => res.send(${JSON.stringify(text)}));
    exports.default = router;
`;
const guard = `
    exports.__esModule = true;
    exports.default = [(req, res, next) => { res.setHeader('x-guard', 'on'); next(); }];
`;

/** 라우트 폴더로 프로젝트를 만들고 라우트 맵을 생성해 번들한다. */
async function bundleRoutes(name: string, paths: string[], routes: Record<string, string>) {
    const root = path.join(workDir, name);
    writeFiles(path.join(root, 'src/app/routes'), routes);
    const generated = spawnSync(
        process.execPath,
        [path.join(projectRoot, 'src/core/scripts/generate-routes-map.js')],
        { cwd: root, encoding: 'utf8' },
    );
    if (generated.status !== 0) throw new Error(generated.stderr);
    return bundle(name, 'production', {
        'main.js': `
                require('@core/register').registerProject({
                    routes: () => import('./.kusto/generated/routes-map'),
                });
                const loadRoutes = require('@lib/http/routing/loadRoutes_V6_Clean').default;
                const app = require('express')();
                loadRoutes(app).then(() => {
                    const server = app.listen(0, '127.0.0.1', async () => {
                        const answers = {};
                        for (const url of ${JSON.stringify(paths)}) {
                            const res = await fetch('http://127.0.0.1:' + server.address().port + url);
                            answers[url] = [res.status, res.status === 200 ? await res.text() : '', res.headers.get('x-guard') ?? ''].join(' ');
                        }
                        console.log(JSON.stringify(answers));
                        process.exit(0);
                    });
                }, (error) => {
                    console.log('BOOT REFUSED ' + error.message.replace(/\\s+/g, ' ').replaceAll('\\\\', '/'));
                    process.exit(1);
                });
            `,
    });
}

async function askSource(name: string, paths: string[]): Promise<Record<string, string>> {
    const loadRoutes = require('@lib/http/routing/loadRoutes_V6_Clean').default;
    const app = express();
    await loadRoutes(app, path.join(workDir, name, 'src/app/routes'));
    const answers: Record<string, string> = {};
    for (const url of paths) {
        const res = await request(app).get(url);
        answers[url] = [
            res.status,
            res.status === 200 ? res.text : '',
            res.headers['x-guard'] ?? '',
        ].join(' ');
    }
    return answers;
}

afterAll(cleanUp);

it('폴더 이름이 route, *.js, app, src, routes 여도 번들은 소스와 같은 핸들러와 가드를 쓴다', async () => {
    const expected = {
        '/maps': '200 maps ',
        '/maps/route': '200 maps/route ',
        '/ext/widget': '200 widget ',
        '/ext/widget.js': '200 widget.js ',
        '/solo/embed.js': '200 embed.js ',
        '/x': '200 top x ',
        '/t/app/routes/x': '200 deep x on',
        '/': '200 root ',
        '/src': '200 src ',
        '/api/app/android': '200 android ',
        '/routes/x': '200 routes x on',
    };
    const paths = Object.keys(expected);
    const file = await bundleRoutes('names', paths, {
        'maps/route.ts': route('maps'),
        'maps/route/route.ts': route('maps/route'),
        'ext/widget/route.ts': route('widget'),
        'ext/widget.js/route.ts': route('widget.js'),
        'solo/embed.js/route.ts': route('embed.js'),
        'x/route.ts': route('top x'),
        't/app/routes/x/route.ts': route('deep x'),
        't/app/routes/x/middleware.ts': guard,
        'route.ts': route('root'),
        'src/route.ts': route('src'),
        'api/app/android/route.ts': route('android'),
        'routes/x/route.ts': route('routes x'),
        'routes/x/middleware.ts': guard,
    });
    expect(await askSource('names', paths)).toEqual(expected);
    expect(JSON.parse(run(file, ''))).toEqual(expected);
}, 90000);

it('route.js 와 middleware.js 는 소스와 번들 모두 무시한다', async () => {
    const expected = { '/both': '200 current ', '/only': '404  ' };
    const paths = Object.keys(expected);
    const file = await bundleRoutes('leftover', paths, {
        'both/route.ts': route('current'),
        'both/route.js': route('stale'),
        'both/middleware.js': guard,
        'only/route.js': route('stale'),
    });
    expect(await askSource('leftover', paths)).toEqual(expected);
    expect(JSON.parse(run(file, ''))).toEqual(expected);
}, 90000);

it('기본 내보내기가 없는 route.ts 는 번들에서도 부팅을 멈춘다', async () => {
    const file = await bundleRoutes('noexport', ['/noexp'], {
        'ok/route.ts': route('ok'),
        'noexp/route.ts': `exports.__esModule = true; require('express').Router();`,
    });
    await expect(askSource('noexport', ['/noexp'])).rejects.toThrow(
        'does not export a valid router',
    );
    expect(run(file, '')).toMatch(
        /^BOOT REFUSED .*noexp\/route\.ts.*does not export a valid router/,
    );
}, 90000);
