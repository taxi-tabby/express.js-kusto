import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';

const SCRIPTS = path.resolve('src/core/scripts');

describe('타입 생성기', () => {
    let root: string;

    const write = (file: string, content: string): void => {
        const target = path.join(root, 'src/app', file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    };
    const run = (script: string) =>
        spawnSync(process.execPath, [path.join(SCRIPTS, `generate-${script}-types.js`)], {
            cwd: root,
            encoding: 'utf8',
        });
    const generate = (script: string): string => {
        execFileSync(process.execPath, [path.join(SCRIPTS, `generate-${script}-types.js`)], {
            cwd: root,
            stdio: 'pipe',
        });
        const name = `generated-${script}-types.ts`;
        return fs.readFileSync(path.join(root, 'src/core/lib/types', name), 'utf8');
    };
    /** 문법 오류 + 중복 선언 */
    const problems = (source: string): string[] => {
        const file = ts.createSourceFile('g.ts', source, ts.ScriptTarget.Latest, true);
        const names = file.statements.flatMap((statement) => {
            if (ts.isImportDeclaration(statement)) {
                const clause = statement.importClause;
                const named = clause?.namedBindings;
                return [
                    clause?.name?.text,
                    ...(named && ts.isNamedImports(named)
                        ? named.elements.map((element) => element.name.text)
                        : []),
                ];
            }
            return ts.isTypeAliasDeclaration(statement) ? [statement.name.text] : [];
        });
        const syntax = (file as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics;
        return [
            ...syntax.map(() => 'syntax error'),
            ...names.filter((name, index) => name && names.indexOf(name) !== index),
        ].map(String);
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-gen-'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    describe('미들웨어 파라미터 매핑', () => {
        const middleware = 'export default () => ({ run: () => undefined });\n';
        const mapping = (source: string): string =>
            source.match(/MIDDLEWARE_PARAM_MAPPING = \{([\s\S]*?)\} as const/)?.[1]?.trim() ?? '';

        it('한 폴더에 여럿이면 이름이 같은 인터페이스끼리 잇는다', () => {
            write('injectable/auth/jwt.middleware.ts', middleware);
            write('injectable/auth/role.middleware.ts', middleware);
            write('injectable/auth/audit.middleware.ts', middleware);
            write('injectable/auth/jwt.middleware.interface.ts', 'export interface JwtParams {}\n');
            write(
                'injectable/auth/role.middleware.interface.ts',
                'export interface RoleParams {}\n',
            );
            expect(mapping(generate('injectable'))).toBe(
                "'authJwt': 'authJwt',\n  'authRole': 'authRole',",
            );
        });

        it('이름이 같은 것이 없으면 폴더에 하나뿐인 인터페이스를 쓴다', () => {
            write('injectable/limit/default.middleware.ts', middleware);
            write('injectable/limit/options.middleware.interface.ts', 'export interface O {}\n');
            expect(mapping(generate('injectable'))).toBe("'limitDefault': 'limitOptions',");
        });
    });

    it('모듈의 이름 있는 export 는 미들웨어로 등록하지 않는다', () => {
        write(
            'injectable/auth/token.module.ts',
            [
                'export interface JwtPayload { sub: string }',
                'export type AuthResult = string;',
                "export const AUTH_HEADER = 'x-auth';",
                'export default class TokenModule {}',
            ].join('\n'),
        );
        const source = generate('injectable');
        expect(source).toContain("'authToken': () => import('@app/injectable/auth/token.module'),");
        expect(source).not.toMatch(/JwtPayload|AuthResult|AUTH_HEADER/);
        expect(problems(source)).toEqual([]);
    });

    it('인터페이스를 내보내지 않은 파라미터 파일은 이름을 지어내지 않고 멈춘다', () => {
        write('injectable/auth/jwt.middleware.interface.ts', 'export type JwtParams = object;\n');
        const result = run('injectable');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('auth/jwt.middleware.interface.ts');
    });

    it('평범한 이름의 파일들이 문법에 맞고 중복 없는 코드를 만든다', () => {
        const module = 'export default class M {}\n';
        write('injectable/2fa.module.ts', module);
        write('injectable/my.service.module.ts', module);
        write('injectable/user-profile/get.module.ts', module);
        write('repos/2fa.repository.ts', module);
        write('repos/order-item.repository.ts', module);
        expect(problems(generate('injectable'))).toEqual([]);
        expect(problems(generate('repository'))).toEqual([]);
    });

    it('같은 이름이 되는 두 파일은 둘 다 알려 주고 종료 코드 1로 멈춘다', () => {
        for (const [script, folder, suffix] of [
            ['injectable', 'injectable', 'module'],
            ['repository', 'repos', 'repository'],
        ] as const) {
            write(`${folder}/user-profile.${suffix}.ts`, 'export default class A {}\n');
            write(`${folder}/user/profile.${suffix}.ts`, 'export default class B {}\n');
            const result = run(script);
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(`user-profile.${suffix}`);
            expect(result.stderr).toContain(`user/profile.${suffix}`);
        }
    });

    it('하이픈이 든 DB 폴더는 올바른 코드를 만든다', () => {
        write('db/order-history/schema.prisma', '');
        write('db/default/schema.prisma', '');
        const source = generate('db');
        expect(problems(source)).toEqual([]);
        expect(source).toContain(
            "import { PrismaClient as DefaultPrismaClient } from '@app/db/default/client';",
        );
        expect(source).toContain("'order-history'");
    });

    it('schema.prisma 가 없는 폴더는 DB 가 아니다', () => {
        write('db/default/schema.prisma', '');
        write('db/notes/README.md', '');
        expect(generate('db')).toContain("export type DatabaseNamesUnion = 'default';");
    });

    it('DB 타입 생성이 실패하면 종료 코드 1', () => {
        write('db/default/schema.prisma', '');
        write('../core/lib/types/generated-db-types.ts/blocker', '');
        expect(run('db').status).toBe(1);
    });
});
