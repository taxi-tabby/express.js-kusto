import * as fs from 'node:fs';
import * as path from 'node:path';
import webpack from 'webpack';
import { cleanUp, makeConfig, runWebpack, workDir, writeFiles } from './_bundle';
import { typecheckCore } from './_typecheck';

const { buildDatabaseTypesContent } = require('@/src/core/scripts/generate-db-types');

/** DB 를 쓰지 않는 서비스(`src/app/db` 가 비었거나 없음)도 `npm run build` 의 두 단계를 통과해야 한다. */
afterAll(cleanUp);

it('DB 가 없을 때 생성되는 타입으로 core 타입 검사가 통과한다', () => {
    expect(
        typecheckCore({
            replace: {
                'src/core/lib/types/generated-db-types.ts': buildDatabaseTypesContent([]),
                'src/core/lib/types/generated-repository-types.ts': `
                    export interface RepositoryTypeMap {}
                    export const REPOSITORY_REGISTRY = {} as const;
                    export type RepositoryName = keyof typeof REPOSITORY_REGISTRY;
                    export type GetRepositoryType<T extends RepositoryName> =
                        T extends keyof RepositoryTypeMap ? RepositoryTypeMap[T] : never;
                `,
            },
        }),
    ).toEqual([]);
}, 60000);

it('DB 폴더가 없어도 webpack 이 dist 를 만든다', async () => {
    const context = path.join(workDir, 'no-database');
    writeFiles(context, {
        'main.js': 'console.log("ok");',
        'src/app/views/index.ejs': 'view',
        'public/robots.txt': 'public',
    });
    const config = makeConfig({}, { mode: 'production' });
    const output = path.join(context, 'dist');
    await runWebpack({
        ...(config as webpack.Configuration),
        context,
        entry: path.join(context, 'main.js'),
        output: { path: output, filename: 'server.js' },
    });
    expect(fs.readdirSync(output).sort()).toEqual(['public', 'server.js', 'views']);
}, 60000);
