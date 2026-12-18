import {
    CLIENT_IP_TOPOLOGY_SAMPLES,
    ClientIpTopologySample,
    createClientIpTopologyProbe,
} from '@lib/http/routing/clientIpMiddleware';

/**
 * 위상 표본 — `req.ip` 가 클라이언트인지 프록시인지를 **배포 뒤에** 확인하는 수단.
 *
 * `req.ip` 가 무엇인지는 코드가 아니라 배포 앞단(CDN · 플랫폼 엣지 · 리버스 프록시)의 사실이다.
 * 표본은 프로세스마다 프록시 헤더를 실은 처음 몇 요청만, **주소 없이 모양만** 남긴다.
 *
 * 이 스위트가 지키는 성질 셋:
 *   1. **주소가 로그에 나가지 않는다.** 표본은 이름 · 종류 · 개수 · 참거짓뿐이다.
 *   2. **상한 뒤로는 아무것도 남기지 않는다** — 매 요청 남기면 진단이 아니라 소음이다.
 *   3. 프록시 헤더가 없는 요청(로컬 개발 등)은 상한을 쓰지 않는다.
 */

const CLIENT = '198.51.100.23';
const CDN_EDGE_V6 = '2001:db8:2049:1::a29f:1a3c'; // 예시 — 문서용 대역(2001:db8::/32) IPv6
const INTERNAL_PROXY = '100.64.0.2'; // 예시 — 플랫폼 내부 프록시

/** 다중 프록시 모양: 플랫폼 엣지가 x-real-ip · XFF 를 덮어쓰고, CF-Connecting-IP 는 그대로 온다. */
const multiProxyHeaders = {
    'x-real-ip': CLIENT,
    'x-forwarded-for': `${CLIENT}, ${INTERNAL_PROXY}`,
    'cf-connecting-ip': CLIENT,
};

function collect(limit = CLIENT_IP_TOPOLOGY_SAMPLES) {
    const samples: ClientIpTopologySample[] = [];
    const probe = createClientIpTopologyProbe(limit, (s) => samples.push(s));
    return { samples, probe };
}

describe('위상 표본 — 모양만 남긴다', () => {
    it('다중 프록시 모양을 그대로 읽는다 — x-real-ip 가 이기고 CF 값과 같다', () => {
        const { samples, probe } = collect();
        probe(multiProxyHeaders, CLIENT, 'x-real-ip', 'header');
        expect(samples).toEqual([
            {
                sample: 1,
                trustedHeader: 'x-real-ip',
                trustedSource: 'header',
                trustedIsIPv6: false,
                xffHops: 2,
                trustedEqualsXffLeftmost: true,
                trustedEqualsXffRightmost: false,
                xRealIpPresent: true,
                cfPresent: true,
                xRealEqualsCf: true,
                cfIsIPv6: false,
            },
        ]);
    });

    it('명시가 없어 trust proxy 가 고른 경우 — 가장 오른쪽(내부 프록시)과 같다고 드러난다', () => {
        const { samples, probe } = collect();
        probe(multiProxyHeaders, INTERNAL_PROXY, null, 'trust-proxy');
        expect(samples[0]).toMatchObject({
            trustedHeader: null,
            trustedSource: 'trust-proxy',
            trustedEqualsXffRightmost: true,
            trustedEqualsXffLeftmost: false,
        });
    });

    it('x-real-ip 가 엣지 주소가 된 경우 — xRealEqualsCf 가 거짓이다', () => {
        const { samples, probe } = collect();
        probe(
            {
                'x-real-ip': CDN_EDGE_V6,
                'x-forwarded-for': `${CDN_EDGE_V6}, ${INTERNAL_PROXY}`,
                'cf-connecting-ip': CLIENT,
            },
            CDN_EDGE_V6,
            'x-real-ip',
            'header',
        );
        expect(samples[0]).toMatchObject({
            xRealEqualsCf: false,
            trustedIsIPv6: true,
            cfIsIPv6: false,
        });
    });

    it('표본에 주소가 하나도 없다 — 어느 입력 주소의 조각도', () => {
        const { samples, probe } = collect(10);
        const inputs = [
            multiProxyHeaders,
            { 'x-real-ip': CDN_EDGE_V6, 'cf-connecting-ip': '2001:db8::7' },
            { 'x-forwarded-for': '203.0.113.7, ::ffff:192.0.2.44, 10.1.2.3' },
            { 'cf-connecting-ip': ' 192.0.2.99 ' },
        ];
        for (const h of inputs) probe(h, CLIENT, 'x-real-ip', 'header');
        expect(samples).toHaveLength(inputs.length);

        const text = JSON.stringify(samples);
        for (const fragment of [
            CLIENT,
            '198.51.100',
            INTERNAL_PROXY,
            '100.64',
            CDN_EDGE_V6,
            '2001:db8:2049',
            '2001:db8',
            '203.0.113',
            '192.0.2',
            '10.1.2.3',
        ]) {
            expect(text).not.toContain(fragment);
        }
        // 공허성 가드: 값이 실제로 계산됐다(전부 null 로 비워서 통과하는 판본을 막는다).
        expect(samples.some((s) => s.xRealEqualsCf === true)).toBe(true);
    });
});

describe('위상 표본 — 상한', () => {
    it('처음 limit 건만 남기고 그 뒤로는 아무것도 남기지 않는다', () => {
        const { samples, probe } = collect(5);
        for (let i = 0; i < 9; i += 1) probe(multiProxyHeaders, CLIENT, 'x-real-ip', 'header');
        expect(samples.map((s) => s.sample)).toEqual([1, 2, 3, 4, 5]);
    });

    it('프록시 헤더가 없는 요청은 상한을 쓰지 않는다', () => {
        const { samples, probe } = collect(2);
        for (let i = 0; i < 5; i += 1) probe({}, '127.0.0.1', null, 'socket');
        probe({ 'x-forwarded-for': '  ' }, '127.0.0.1', null, 'socket');
        expect(samples).toHaveLength(0);
        probe(multiProxyHeaders, CLIENT, 'x-real-ip', 'header');
        expect(samples.map((s) => s.sample)).toEqual([1]);
    });

    it('sink 가 던져도 밖으로 나가지 않는다 — 진단이 요청을 죽이지 않는다', () => {
        const probe = createClientIpTopologyProbe(5, () => {
            throw new Error('logger down');
        });
        expect(() => probe(multiProxyHeaders, CLIENT, 'x-real-ip', 'header')).not.toThrow();
    });
});

describe('위상 표본 — 미들웨어 배선', () => {
    afterEach(() => {
        jest.dontMock('@ext/winston');
        jest.resetModules();
        delete process.env.TRUSTED_CLIENT_IP_HEADER;
    });

    it('미들웨어가 처음 몇 요청만 Info 로 남기고, 그 줄에 주소가 없다', () => {
        const info = jest.fn();
        jest.resetModules();
        jest.doMock('@ext/winston', () => ({ log: { Info: info } }));
        const { clientIpMiddleware } = require('@lib/http/routing/clientIpMiddleware');

        process.env.TRUSTED_CLIENT_IP_HEADER = 'x-real-ip';
        for (let i = 0; i < CLIENT_IP_TOPOLOGY_SAMPLES + 4; i += 1) {
            const req: any = {
                ip: INTERNAL_PROXY,
                headers: multiProxyHeaders,
                socket: { remoteAddress: '100.64.0.9' },
            };
            clientIpMiddleware(req, {} as any, () => undefined);
            expect(req.ip).toBe(CLIENT);
        }

        expect(info).toHaveBeenCalledTimes(CLIENT_IP_TOPOLOGY_SAMPLES);
        expect(info.mock.calls[0][0]).toBe('client-ip topology sample');
        expect(info.mock.calls[0][1]).toMatchObject({
            trustedSource: 'header',
            xRealEqualsCf: true,
        });
        const text = JSON.stringify(info.mock.calls);
        expect(text).not.toContain('198.51.100');
        expect(text).not.toContain('100.64');
    });
});
