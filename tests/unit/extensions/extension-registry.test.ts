import { log } from '@ext/winston';
import { extensionRegistry } from '@lib/extensions/extensionRegistry';
import type { KustoExtension } from '@lib/extensions/extensionTypes';

describe('extensionRegistry', () => {
    afterEach(() => extensionRegistry.clear());

    it('이름이 중복된 확장은 무시한다', () => {
        extensionRegistry.register({ name: 'a' } as KustoExtension);
        extensionRegistry.register({ name: 'a' } as KustoExtension);
        expect(extensionRegistry.getAll().length).toBe(1);
    });

    it('runInit 이 onInit 훅을 등록 순서로 실행한다', async () => {
        const order: string[] = [];
        extensionRegistry.register({
            name: 'a',
            onInit: () => {
                order.push('a');
            },
        } as KustoExtension);
        extensionRegistry.register({
            name: 'b',
            onInit: async () => {
                order.push('b');
            },
        } as KustoExtension);
        await extensionRegistry.runInit({} as any);
        expect(order).toEqual(['a', 'b']);
    });

    it('runInit 에서 발생한 에러를 re-throw 한다(fail-fast)', async () => {
        extensionRegistry.register({
            name: 'a',
            onInit: () => {
                throw new Error('boom');
            },
        } as KustoExtension);
        await expect(extensionRegistry.runInit({} as any)).rejects.toThrow('boom');
    });

    it('register 는 저장 성공 시 true, 중복 이름이면 false 를 반환한다', () => {
        expect(extensionRegistry.register({ name: 'a' } as KustoExtension)).toBe(true);
        expect(extensionRegistry.register({ name: 'a' } as KustoExtension)).toBe(false);
    });

    it('runBuild 가 onBuild 훅을 실행한다', async () => {
        const order: string[] = [];
        extensionRegistry.register({
            name: 'a',
            onBuild: () => {
                order.push('a');
            },
        } as KustoExtension);
        extensionRegistry.register({ name: 'b' } as KustoExtension); // onBuild 없음 → 스킵
        await extensionRegistry.runBuild({} as any);
        expect(order).toEqual(['a']);
    });

    it('runBuild 에서 발생한 에러를 re-throw 한다(fail-fast)', async () => {
        extensionRegistry.register({
            name: 'a',
            onBuild: () => {
                throw new Error('boom');
            },
        } as KustoExtension);
        await expect(extensionRegistry.runBuild({} as any)).rejects.toThrow('boom');
    });

    it('clear 가 등록된 확장을 모두 비운다', () => {
        extensionRegistry.register({ name: 'a' } as KustoExtension);
        extensionRegistry.clear();
        expect(extensionRegistry.getAll().length).toBe(0);
    });

    describe('runShutdown', () => {
        const ctx = (graceMs = 1000) => ({ graceMs, drained: Promise.resolve(true), log });
        const add = async (...extensions: KustoExtension[]) => {
            extensions.forEach((extension) => extensionRegistry.register(extension));
            await extensionRegistry.runInit({} as any);
        };
        afterEach(() => jest.restoreAllMocks());

        it('훅을 동시에 시작하고, 하나가 실패해도 나머지를 끝까지 기다린다', async () => {
            const error = jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
            const events: string[] = [];
            await add(
                {
                    name: 'slow',
                    async onShutdown() {
                        events.push('slow start');
                        await new Promise((resolve) => setTimeout(resolve, 50));
                        events.push('slow end');
                    },
                },
                {
                    name: 'broken',
                    onShutdown() {
                        events.push('broken');
                        throw new Error('boom');
                    },
                },
                { name: 'none' },
            );
            await extensionRegistry.runShutdown(ctx());
            expect(events).toEqual(['slow start', 'broken', 'slow end']);
            expect(error.mock.calls[0]?.[0]).toContain("'broken' onShutdown failed");
        });

        it('끝나지 않는 훅은 유예가 지나면 이름을 남기고 넘어간다', async () => {
            jest.useFakeTimers();
            try {
                const warn = jest.spyOn(log, 'Warn').mockImplementation(() => undefined as any);
                await add(
                    { name: 'stuck', onShutdown: () => new Promise<void>(() => undefined) },
                    { name: 'fine', onShutdown: () => undefined },
                );
                let ended = false;
                const done = extensionRegistry.runShutdown(ctx(1000)).then(() => (ended = true));
                await jest.advanceTimersByTimeAsync(5900);
                expect(ended).toBe(false);
                await jest.advanceTimersByTimeAsync(200);
                await done;
                expect(warn).toHaveBeenCalledWith(expect.any(String), { extensions: ['stuck'] });
            } finally {
                jest.useRealTimers();
            }
        });

        it('onInit 을 마치지 않은 확장의 훅은 부르지 않는다', async () => {
            jest.spyOn(log, 'Error').mockImplementation(() => undefined as any);
            const onShutdown = jest.fn();
            const failing = {
                name: 'a',
                onInit: () => {
                    throw new Error('no');
                },
                onShutdown,
            };
            await expect(add(failing, { name: 'b', onShutdown })).rejects.toThrow('no');
            await extensionRegistry.runShutdown(ctx());
            expect(onShutdown).not.toHaveBeenCalled();
        });
    });
});
