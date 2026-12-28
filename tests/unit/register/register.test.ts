import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const root = path.resolve(__dirname, '../../..');

/** 코어와 프로젝트의 경계(`@core/register`). */
describe('@core/register', () => {
    afterEach(() => jest.resetModules());

    it('src/core 는 src/app 이나 생성 파일을 import 하지 않는다', () => {
        const offenders: string[] = [];
        const visit = (dir: string): void => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const file = path.join(dir, entry.name);
                if (entry.isDirectory()) visit(file);
                else if (/\.(ts|js)$/.test(entry.name)) {
                    const { importedFiles } = ts.preProcessFile(fs.readFileSync(file, 'utf8'));
                    for (const { fileName } of importedFiles) {
                        if (fileName.includes('${')) continue; // 생성기의 템플릿 문자열
                        if (/^@(app|db)\/|\/app\/|\.kusto|core\/tmp/.test(fileName)) {
                            offenders.push(`${path.relative(root, file)}: ${fileName}`);
                        }
                    }
                }
            }
        };
        visit(path.join(root, 'src/core'));
        expect(offenders).toEqual([]);
    });

    it('등록한 앱 정보를 API 응답의 구현 이름으로 쓴다', () => {
        const { registerProject } = require('@core/register');
        const { getImplementationString } = require('@lib/config/packageInfo');
        expect(getImplementationString()).toBe('kusto-server v0.0.0');
        registerProject({ app: { name: 'my-api', version: '1.4.0' } });
        expect(getImplementationString()).toBe('my-api v1.4.0');
    });

    it('등록하지 않고 모듈이나 저장소를 실으면 빈 채로 넘어가지 않고 던진다', async () => {
        const { registerProject } = require('@core/register');
        const { DependencyInjector } = require('@lib/data/di/dependencyInjector');
        const { RepositoryManager } = require('@lib/data/database/repositoryManager');
        const { log } = require('@ext/winston');
        jest.spyOn(log, 'Error').mockImplementation(() => undefined);
        for (const manager of [DependencyInjector.getInstance(), RepositoryManager.getInstance()]) {
            await expect(manager.initialize()).rejects.toThrow(/No project is registered/);
        }
        registerProject({});
        await expect(DependencyInjector.getInstance().initialize()).resolves.toBeUndefined();
    });

    it('등록한 이름만 타입으로 받고, 없는 이름과 틀린 인자는 오류다', () => {
        const { config } = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
        const { options } = ts.parseJsonConfigFileContent(
            { ...config, include: [], files: ['x.ts'] },
            ts.sys,
            root,
        );
        const file = path.join(root, 'src/__register_types__.ts').replace(/\\/g, '/');
        const source = `
            import { ExpressRouter } from '@lib/http/routing/expressRouter';
            import { prismaManager } from '@lib/data/database/prismaManager';
            import { repositoryManager } from '@lib/data/database/repositoryManager';
            import { BaseRepository } from '@lib/data/database/baseRepository';
            declare module '@core/register' {
                interface ProjectDatabases { shop: { item: { findMany(): Promise<number[]> } } }
                interface Injectable { greeter: { hello(): string } }
                interface Middleware { authJwt: object; plain: object }
                interface MiddlewareParams { authJwt: { secret: string } }
                interface MiddlewareParamMapping { authJwt: 'authJwt' }
                interface RepositoryTypeMap { order: { total(): number } }
            }
            const router = new ExpressRouter();
            router.WITH('authJwt', { secret: 'x' }).WITH('plain').GET((req, res, injected, repo, db) => {
                const a: string = injected.greeter.hello();
                const b: number = repo.getRepository('order').total();
                const c: Promise<number[]> = db.getWrap('shop').item.findMany();
                const d: string | undefined = req.with.authJwt?.secret;
                db.getWrap('unknown-db').anything;
                // @ts-expect-error
                injected.missing;
                // @ts-expect-error
                repo.getRepository('missing');
                // @ts-expect-error
                db.getWrap('shop').missing;
            });
            // @ts-expect-error
            router.WITH('missing');
            // @ts-expect-error
            router.WITH('authJwt', { secret: 1 });
            // @ts-expect-error
            router.CRUD('missing', 'item', { only: ['index'], serialize: 'all' });
            router.CRUD('shop', 'item', { only: ['destroy'] });
            router.CRUD('shop', 'item', { only: ['index', 'show', 'destroy'], serialize: { pick: ['title'] } });
            router.CRUD('shop', 'item', { only: ['index'], serialize: (row, req) => ({ title: row.title, ip: req.ip }) });
            router.CRUD('shop', 'item', { only: ['index', 'create'], serialize: 'all', allowedAttributes: ['title'] });
            router.CRUD('shop', 'item', { only: ['update'], serialize: 'all', allowedAttributes: 'all', allowedIncludes: 'all', serializeIncludes: 'all' });
            router.CRUD('shop', 'item', { only: ['show'], serialize: 'all', serializeIncludes: { a: 'all', b: { omit: ['c'] } } });
            router.CRUD('shop', 'item', { except: ['create', 'update'], serialize: { omit: ['title'] } });
            // @ts-expect-error
            router.CRUD('shop', 'item', { only: ['index', 'create'], serialize: 'all' });
            // @ts-expect-error
            router.CRUD('shop', 'item', { only: ['update'], serialize: 'all', allowedAttributes: 'title' });
            // @ts-expect-error
            router.CRUD('shop', 'item', { only: ['index'] });
            // @ts-expect-error
            router.CRUD('shop', 'item', { only: ['create'], allowedAttributes: 'all' });
            // @ts-expect-error
            router.CRUD('shop', 'item', { except: ['create', 'update'] });
            // @ts-expect-error
            router.CRUD('shop', 'item', { only: ['index'], serialize: 'title' });
            // @ts-expect-error
            abstract class Bad extends BaseRepository<'missing'> {}
            export const client = prismaManager.getClient('shop').then((shop) => shop.item.findMany());
            export { repositoryManager };
        `;
        const host = ts.createCompilerHost(options);
        const { fileExists, readFile, getSourceFile } = host;
        host.fileExists = (name) => name === file || fileExists(name);
        host.readFile = (name) => (name === file ? source : readFile(name));
        host.getSourceFile = (name, version, ...rest) =>
            name === file
                ? ts.createSourceFile(name, source, version)
                : getSourceFile.call(host, name, version, ...rest);
        const program = ts.createProgram({
            rootNames: [file],
            options: { ...options, noEmit: true },
            host,
        });
        const errors = program
            .getSemanticDiagnostics(program.getSourceFile(file))
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        expect(errors).toEqual([]);
    }, 60000);
});
