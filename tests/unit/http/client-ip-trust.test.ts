import { clientIpMiddleware } from '@lib/http/routing/clientIpMiddleware';

/**
 * 보안 회귀: `req.ip` 는 **요청자가 보낸 헤더로 결정되지 않아야 한다.**
 *
 * 예전 `clientIpMiddleware` 는 trust proxy 와 관계없이 네 헤더
 * (`cf-connecting-ip` · `true-client-ip` · `x-real-ip` · `x-forwarded-for`)를 그 순서로 읽어
 * `req.ip` 로 삼았다. 넷 다 요청자가 보낼 수 있는 값이라 `req.ip` 가 공격자 통제였다 —
 * `req.ip` 를 축으로 쓰는 레이트 리밋 · 감사 기록 · 세션 해시가 전부 위조 가능했다.
 *
 * 이 스위트가 지키는 성질: **제공자 헤더는 기본으로 신뢰되지 않는다.** 배포가
 * `TRUSTED_CLIENT_IP_HEADER` 로 이름을 하나 주었을 때만 그 헤더를 쓴다.
 *
 * `x-forwarded-for` 도 여기서 단언한다 — 이 미들웨어가 그 헤더를 **직접** 읽지 않는다는
 * 성질이다. XFF 를 어떻게 접는지(`trust proxy = 1` 이면 가장 오른쪽)는 proxy-addr 의 몫이고
 * 실제 Express 를 띄우는 `tests/integration/middleware/global-middleware.integration.test.ts` 가 잰다.
 */

/**
 * `clientIpMiddleware` 를 한 번 돌리고 `req.ip` 와 `clientIpInfo` 를 돌려준다.
 *
 * `socketIp` 에 `null` 을 주면 "소켓 주소가 없다" 다(`undefined` 는 기본 인자로 되돌아간다).
 */
function run(
    headers: Record<string, string>,
    expressIp?: string,
    socketIp: string | null = '10.0.0.5',
) {
    const req: any = {
        ip: expressIp,
        headers,
        socket: { remoteAddress: socketIp ?? undefined },
    };
    let called = false;
    clientIpMiddleware(
        req,
        {} as any,
        (() => {
            called = true;
        }) as any,
    );
    return { ip: req.ip as string | undefined, info: req.clientIpInfo, called };
}

const SPOOF = '203.0.113.7';

describe('clientIpMiddleware — 제공자 헤더는 기본으로 신뢰하지 않는다', () => {
    const saved = process.env.TRUSTED_CLIENT_IP_HEADER;
    beforeEach(() => {
        delete process.env.TRUSTED_CLIENT_IP_HEADER;
    });
    afterAll(() => {
        if (saved === undefined) delete process.env.TRUSTED_CLIENT_IP_HEADER;
        else process.env.TRUSTED_CLIENT_IP_HEADER = saved;
    });

    it('next() 를 부른다 — 이 시험이 공허하지 않다', () => {
        expect(run({}).called).toBe(true);
    });

    it.each(['cf-connecting-ip', 'true-client-ip', 'x-real-ip', 'x-forwarded-for'])(
        '%s 를 보내도 req.ip 가 되지 않는다',
        (header) => {
            const { ip } = run({ [header]: SPOOF }, undefined, '10.0.0.5');
            expect(ip).toBe('10.0.0.5');
            expect(ip).not.toBe(SPOOF);
        },
    );

    it('여러 항목짜리 XFF 도 이 미들웨어가 직접 읽지 않는다 — 양쪽 끝 모두', () => {
        const { ip } = run({ 'x-forwarded-for': `1.1.1.1, ${SPOOF}` }, undefined, '10.0.0.5');
        expect(ip).toBe('10.0.0.5');
    });

    it('셋을 한꺼번에 보내도 소용없다 — 체인 전체가 신뢰에서 빠졌다', () => {
        const { ip } = run(
            {
                'cf-connecting-ip': SPOOF,
                'true-client-ip': '203.0.113.8',
                'x-real-ip': '203.0.113.9',
            },
            undefined,
            '10.0.0.5',
        );
        expect(ip).toBe('10.0.0.5');
    });

    it('Express 가 trust proxy 로 계산한 값이 있으면 그것이 req.ip 다', () => {
        const { ip } = run({ 'cf-connecting-ip': SPOOF }, '198.51.100.23', '10.0.0.5');
        expect(ip).toBe('198.51.100.23');
    });

    it('::ffff: 접두는 정규화된다', () => {
        expect(run({}, '::ffff:198.51.100.23').ip).toBe('198.51.100.23');
    });

    it('아무것도 없으면 소켓 피어다', () => {
        expect(run({}, undefined, '::ffff:10.0.0.7').ip).toBe('10.0.0.7');
    });

    // ── req.ip 는 주소이거나 없다 ──────────────────────────────────────────
    //
    // proxy-addr 는 XFF 의 가장 오른쪽 **토큰**을 검증 없이 돌려준다. 그 값을 그대로 쓰면
    // `req.ip` 가 임의 길이 · 임의 문자열이 되고, 그것을 키로 쓰는 맵의 건수 상한은 바이트를
    // 묶지 못한다. 그래서 세 후보 전부 `net.isIP` 를 지나야 한다.
    it.each([
        ['주소가 아닌 문자열', 'not-an-ip-at-all'],
        ['구분자가 섞인 값', 'a|b|c'],
        ['느슨한 IPv6 패턴이 통과시키던 값', '1:2:3'],
        ['콜론 연속', ':::::::'],
        ['앞자리 0 이 붙은 IPv4', '001.002.003.004'],
        ['긴 값', 'B'.repeat(4000)],
    ])('Express 가 %s 를 주면 req.ip 가 되지 않는다', (_label, bad) => {
        const { ip } = run({}, bad, '10.0.0.5');
        expect(ip).toBe('10.0.0.5');
    });

    it('소켓 피어도 주소가 아니면 쓰지 않는다 — req.ip 는 주소이거나 undefined 다', () => {
        const { ip, info } = run({}, undefined, 'junk-socket-value');
        expect(ip).toBeUndefined();
        expect(info.trusted).toBeUndefined();
    });

    it('출처가 아무것도 없으면 undefined 다', () => {
        const { ip, info } = run({}, undefined, null);
        expect(ip).toBeUndefined();
        expect(info.trusted).toBeUndefined();
    });
});

describe('clientIpMiddleware — 배포가 명시하면 그 헤더 하나만 신뢰한다', () => {
    const saved = process.env.TRUSTED_CLIENT_IP_HEADER;
    afterAll(() => {
        if (saved === undefined) delete process.env.TRUSTED_CLIENT_IP_HEADER;
        else process.env.TRUSTED_CLIENT_IP_HEADER = saved;
    });

    it('명시한 헤더는 req.ip 가 된다', () => {
        process.env.TRUSTED_CLIENT_IP_HEADER = 'cf-connecting-ip';
        expect(run({ 'cf-connecting-ip': SPOOF }, '198.51.100.23').ip).toBe(SPOOF);
    });

    it('명시하지 않은 다른 헤더는 여전히 무시된다 — 옵트인은 하나다', () => {
        process.env.TRUSTED_CLIENT_IP_HEADER = 'cf-connecting-ip';
        const { ip } = run({ 'x-real-ip': SPOOF }, '198.51.100.23');
        expect(ip).toBe('198.51.100.23');
    });

    it('명시한 헤더가 IP 가 아니면 쓰지 않는다', () => {
        process.env.TRUSTED_CLIENT_IP_HEADER = 'cf-connecting-ip';
        expect(run({ 'cf-connecting-ip': 'not-an-ip' }, '198.51.100.23').ip).toBe('198.51.100.23');
    });

    it('이름 대소문자와 공백을 접는다 — 설정 실수로 조용히 꺼지지 않게', () => {
        process.env.TRUSTED_CLIENT_IP_HEADER = '  CF-Connecting-IP  ';
        expect(run({ 'cf-connecting-ip': SPOOF }, '198.51.100.23').ip).toBe(SPOOF);
    });

    // 프록시가 둘 이상인 배포(CDN → 플랫폼 엣지 → 앱): XFF 의 가장 오른쪽은 가장 가까운 프록시이고
    // `trust proxy = 1` 이 고르는 값(`expressIp`)이 바로 그것이다. 가장 가까운 프록시가 **덮어쓰는**
    // 헤더를 명시하면 그 헤더가 이긴다. 명시가 없으면 모든 요청이 그 프록시 주소 하나로 접힌다.
    it('다중 프록시 — 덮어쓰는 헤더를 명시하면 XFF 가장 오른쪽(내부 프록시)이 아니라 그 값이다', () => {
        const INTERNAL_PROXY = '100.64.0.2';
        const headers = {
            'x-real-ip': '198.51.100.23',
            'x-forwarded-for': `198.51.100.23, ${INTERNAL_PROXY}`,
            'cf-connecting-ip': '198.51.100.23',
        };
        process.env.TRUSTED_CLIENT_IP_HEADER = 'x-real-ip';
        expect(run(headers, INTERNAL_PROXY, '100.64.0.9').ip).toBe('198.51.100.23');
        delete process.env.TRUSTED_CLIENT_IP_HEADER;
        expect(run(headers, INTERNAL_PROXY, '100.64.0.9').ip).toBe(INTERNAL_PROXY);
    });
});

describe('clientIpInfo — 주장된 값은 원문으로만 남고, 그것이 req.ip 는 아니다', () => {
    it('주장된 헤더는 headers 에 원문으로 남고, 해석된 체인 결과(resolved)는 없다', () => {
        delete process.env.TRUSTED_CLIENT_IP_HEADER;
        const { ip, info } = run({ 'cf-connecting-ip': SPOOF }, '198.51.100.23', '10.0.0.5');
        expect(info).not.toHaveProperty('resolved');
        expect(info.headers['cf-connecting-ip']).toBe(SPOOF);
        expect(info.trusted).toBe('198.51.100.23');
        expect(ip).toBe(info.trusted);
        expect(info.trustedHeader).toBeNull();
        expect([info.original, info.socket]).toEqual(['198.51.100.23', '10.0.0.5']);
    });

    it('trustedHeader 는 무엇을 신뢰했는지 적는다', () => {
        process.env.TRUSTED_CLIENT_IP_HEADER = 'x-real-ip';
        const { info } = run({ 'x-real-ip': SPOOF });
        expect([info.trustedHeader, info.trusted]).toEqual(['x-real-ip', SPOOF]);
        delete process.env.TRUSTED_CLIENT_IP_HEADER;
    });
});

/**
 * `/api/schema` 의 루프백 게이트는 `req.ip` 가 아니라 실제 TCP 피어만 본다.
 * 예전 게이트는 `req.ip` 를 먼저 보고 부분 문자열 비교까지 해서, 요청자 헤더 한 줄
 * (`CF-Connecting-IP: 127.0.0.1`)로 통과됐다. 신뢰 헤더를 **명시한** 배포에서도 그 헤더는
 * 요청자가 프록시를 우회하면 고를 수 있으므로 게이트에 쓸 수 없다.
 */
describe('SchemaApiRouter 루프백 게이트 — 헤더로 우회되지 않는다', () => {
    const savedEnv = { ...process.env };
    afterEach(() => {
        process.env = { ...savedEnv };
        jest.resetModules();
    });

    function gate(
        trustedHeader: string | undefined,
        socketIp: string,
        headers: Record<string, string> = { 'cf-connecting-ip': '127.0.0.1' },
    ) {
        process.env.NODE_ENV = 'development';
        process.env.ENABLE_SCHEMA_API = 'true';
        if (trustedHeader === undefined) delete process.env.TRUSTED_CLIENT_IP_HEADER;
        else process.env.TRUSTED_CLIENT_IP_HEADER = trustedHeader;

        let status = 200;
        let passed = false;
        jest.isolateModules(() => {
            const { clientIpMiddleware: mw } = require('@lib/http/routing/clientIpMiddleware');
            const { SchemaApiRouter } = require('@lib/devtools/schema-api/schemaApiRouter');
            const req: any = {
                ip: undefined,
                headers,
                socket: { remoteAddress: socketIp },
            };
            mw(req, {} as any, () => undefined);
            const res: any = {
                status(code: number) {
                    status = code;
                    return res;
                },
                json() {
                    return res;
                },
            };
            const router = new SchemaApiRouter() as any;
            router.developmentOnlyMiddleware(req, res, () => {
                passed = true;
            });
        });
        return { status, passed };
    }

    it('원격 소켓에서 CF-Connecting-IP: 127.0.0.1 로는 통과하지 못한다 (기본: 헤더 불신)', () => {
        expect(gate(undefined, '203.0.113.9')).toEqual({ status: 403, passed: false });
    });

    it('신뢰 헤더로 명시돼 req.ip 가 127.0.0.1 이 돼도 원격 소켓은 통과하지 못한다', () => {
        expect(gate('cf-connecting-ip', '203.0.113.9')).toEqual({ status: 403, passed: false });
    });

    it('프록시 헤더 없는 루프백 소켓은 통과한다 — 이 시험이 공허하지 않다', () => {
        expect(gate(undefined, '127.0.0.1', {})).toEqual({ status: 200, passed: true });
    });
});
