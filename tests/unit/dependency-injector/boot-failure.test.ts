// Loader item failures are collected and thrown as BootFailure (see @lib/data/bootFailure).
// Previously a throwing module/middleware/repository was swallowed with log.Error and boot
// continued, so routes using the missing item returned 500 only at request time.

describe('boot loaders - an item failure refuses boot', () => {
    afterEach(() => {
        jest.resetModules();
        jest.restoreAllMocks();
    });

    function loadInjector(registries: { MODULE_REGISTRY: object; MIDDLEWARE_REGISTRY: object }) {
        jest.resetModules();
        jest.doMock('@lib/types/generated-injectable-types', () => registries);
        const { DependencyInjector } = require('@lib/data/di/dependencyInjector');
        const { BootFailure } = require('@lib/data/bootFailure');
        const di = DependencyInjector.getInstance();
        di.clear();
        return { di, BootFailure };
    }

    it('모듈 생성자 · 미들웨어 팩토리의 예외를 모두 모아 BootFailure 로 던진다', async () => {
        const { di, BootFailure } = loadInjector({
            MODULE_REGISTRY: {
                goodModule: async () => ({ default: class {} }),
                bootProbeModule: async () => ({
                    default: class {
                        constructor() {
                            throw new Error('BOOT REFUSED — module probe');
                        }
                    },
                }),
                // ts-node 컴파일 실패처럼 import 자체가 reject 되는 경우
                brokenImport: async () => {
                    throw new Error('Unable to compile TypeScript:\nsrc/x.ts(1,1): error TS2339');
                },
            },
            MIDDLEWARE_REGISTRY: {
                bootProbe: async () => ({
                    default: () => {
                        throw new Error('BOOT REFUSED — probe');
                    },
                }),
            },
        });

        const error = await di.initialize().then(
            () => null,
            (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(BootFailure);
        // 첫 실패에서 멈추지 않는다 — 깨진 항목이 전부 한 번에 보인다.
        expect(error.failures.map((f: any) => `${f.stage}:${f.name}`)).toEqual([
            'module:bootProbeModule',
            'module:brokenImport',
            'middleware:bootProbe',
        ]);
        // 여러 줄 메시지는 첫 줄만 목록에 들어간다.
        expect(error.message).toContain('module brokenImport (Unable to compile TypeScript:)');
        expect(error.message).not.toContain('TS2339');
        // 초기화되지 않은 채로 남는다 — 반쯤 실린 컨테이너를 내주지 않는다.
        expect(() => di.getInjectedModules()).toThrow(/not initialized/);
    });

    it('async 미들웨어 팩토리는 결과를 기다려 싣고, 거절은 부팅을 막는다', async () => {
        const guard = () => 'guard';
        const ready = loadInjector({
            MODULE_REGISTRY: {},
            MIDDLEWARE_REGISTRY: { auth: async () => ({ default: async () => guard }) },
        });
        await ready.di.initialize();
        expect(ready.di.getMiddleware('auth')).toBe(guard);

        const broken = loadInjector({
            MODULE_REGISTRY: {},
            MIDDLEWARE_REGISTRY: {
                auth: async () => ({ default: async () => Promise.reject(new Error('no key')) }),
            },
        });
        await expect(broken.di.initialize()).rejects.toBeInstanceOf(broken.BootFailure);
    });

    it('실패가 없으면 그대로 초기화된다', async () => {
        const { di } = loadInjector({
            MODULE_REGISTRY: { goodModule: async () => ({ default: class {} }) },
            MIDDLEWARE_REGISTRY: { goodMiddleware: async () => ({ default: () => ({}) }) },
        });

        await expect(di.initialize()).resolves.toBeUndefined();
        expect(di.getModule('goodModule')).toBeDefined();
        expect(di.getMiddleware('goodMiddleware')).toBeDefined();
    });

    it('RepositoryManager 도 리포지토리 실패를 모아 BootFailure 로 던진다', async () => {
        jest.resetModules();
        jest.doMock('@lib/data/database/prismaManager', () => ({
            PrismaManager: { getInstance: () => ({}) },
        }));
        jest.doMock('@lib/types/generated-repository-types', () => ({
            REPOSITORY_REGISTRY: {
                good: async () => ({ default: class {} }),
                throwing: async () => ({
                    default: class {
                        constructor() {
                            throw new Error('repo probe');
                        }
                    },
                }),
                notCtor: async () => ({ default: 42 }),
            },
        }));
        const { RepositoryManager } = require('@lib/data/database/repositoryManager');
        const { BootFailure } = require('@lib/data/bootFailure');
        const manager = RepositoryManager.getInstance();

        const error = await manager.initialize().then(
            () => null,
            (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(BootFailure);
        expect(error.failures.map((f: any) => `${f.stage}:${f.name}`)).toEqual([
            'repository:throwing',
            'repository:notCtor',
        ]);
        expect(manager.hasRepository('good')).toBe(false);
    });
});
