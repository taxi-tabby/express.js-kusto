/**
 * 보안 회귀: 프레임워크 진입점(`src/index.ts`)의 `trustProxy` 가 `TRUST_PROXY` 를 따른다.
 *
 * 예전 진입점은 `trustProxy: true` 를 박아 두어 `TRUST_PROXY=false` 가 아무 일도 하지 않았다.
 * 프록시 없이 직접 노출된 호스트에서 trust proxy 가 켜져 있으면 XFF 의 가장 오른쪽 = 요청자가 보낸
 * 값이 `req.ip` 가 된다. 이 시험은 진입점을 실제로 import 하되 Application 을 가짜로 바꿔 서버를
 * 띄우지 않고, 넘겨진 설정만 잡는다.
 */
describe('src/index.ts — trustProxy 는 TRUST_PROXY 를 따른다', () => {
    const OLD_ENV = process.env;

    afterEach(() => {
        process.env = OLD_ENV;
        jest.resetModules();
    });

    function bootEntry(trustProxyEnv: string | undefined): { trustProxy?: boolean } {
        jest.resetModules();
        process.env = { ...OLD_ENV };
        if (trustProxyEnv === undefined) delete process.env.TRUST_PROXY;
        else process.env.TRUST_PROXY = trustProxyEnv;

        const captured: { config?: { trustProxy?: boolean } } = {};
        const noopLog = { Debug: jest.fn(), Info: jest.fn(), Error: jest.fn(), Warn: jest.fn() };

        jest.doMock('../../../src/core/external/moduleAliases', () => ({
            registerModuleAliases: jest.fn(),
        }));
        // 개발자의 .env 가 시험이 정한 TRUST_PROXY 를 바꾸지 않게 한다.
        jest.doMock('../../../src/core/lib/config/bootEnv', () => ({}));
        jest.doMock('../../../src/core/lib/config/environmentLoader', () => ({
            EnvironmentLoader: {
                load: jest.fn(),
                get: jest.fn((_k: string, d: string) => d),
                isProduction: () => false,
                isDevelopment: () => true,
            },
        }));
        jest.doMock('../../../src/core/bootstrap/Core', () => ({
            resolveServerDefaults: () => ({ port: 3000, host: '127.0.0.1' }),
        }));
        jest.doMock('../../../src/core', () => ({
            log: noopLog,
            BootFailure: class BootFailure extends Error {},
            Application: class FakeApplication {
                express = { disable: jest.fn() };
                constructor(config: { trustProxy?: boolean }) {
                    captured.config = config;
                }
                start() {
                    return new Promise(() => undefined); // 끝나지 않는다 — 서버를 띄우지 않는다
                }
            },
        }));

        jest.isolateModules(() => {
            require('../../../src/index');
        });
        return captured.config ?? {};
    }

    it('미설정이면 켠다 — 기존 단일 프록시 배포 호환', () => {
        expect(bootEntry(undefined).trustProxy).toBe(true);
    });

    it('TRUST_PROXY=true 면 켠다', () => {
        expect(bootEntry('true').trustProxy).toBe(true);
    });

    it('TRUST_PROXY=false 면 끈다 — 직접 노출 호스트가 끌 수 있어야 한다', () => {
        expect(bootEntry('false').trustProxy).toBe(false);
    });
});
