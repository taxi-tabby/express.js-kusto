import { isIP } from 'node:net';
import { Request, Response, NextFunction } from 'express';
import { log } from '@ext/winston';

/**
 * 클라이언트 IP 신뢰 모델
 * ======================
 *
 * `req.ip` 는 레이트 리밋 키 · 감사 기록 · 세션 해시 등 **보안 판정의 입력**이다. 그래서 이
 * 미들웨어는 요청자가 보낼 수 있는 값으로 `req.ip` 를 정하지 않는다.
 *
 * **헤더 체인은 기본으로 믿지 않는다.** `CF-Connecting-IP` · `True-Client-IP` · `X-Real-IP` ·
 * `X-Forwarded-For` 는 전부 요청자가 직접 보낼 수 있다. 앞단 프록시를 우회해 앱에 닿은 요청은
 * 그 값을 마음대로 고른다. 프레임워크는 자기 앞에 무엇이 있는지 알 수 없으므로, 배포가 명시하지
 * 않은 헤더는 신뢰하지 않는다(fail-closed).
 *
 * `req.ip` 는 다음 순서의 첫 값이다:
 *   1. `TRUSTED_CLIENT_IP_HEADER` 로 **명시된** 헤더 하나(이름은 대소문자 무시).
 *   2. Express `trust proxy` 가 계산한 값. Core 는 `trustProxy` 가 켜지면 홉 수를 1 로 두므로
 *      proxy-addr 가 XFF 의 **가장 오른쪽** 항목을 고른다. 이 값이 클라이언트라는 것은
 *      **XFF 를 덧붙이는 프록시가 실제로 바로 앞에 있을 때만** 참이다 — 그때 가장 오른쪽은 그
 *      프록시가 쓴 값이라 요청자가 앞에 끼워 넣은 값이 선택되지 않는다. 프록시가 없는 호스트에서는
 *      가장 오른쪽이 곧 요청자가 보낸 값이다. 프록시 없이 노출되는 배포는 `TRUST_PROXY=false` 로 끈다.
 *   3. 소켓 피어 주소.
 *
 * **프록시가 둘 이상이면**(예: CDN → 플랫폼 엣지 → 앱) 가장 오른쪽은 클라이언트가 아니라 프록시
 * 중 하나이고, 모든 요청의 `req.ip` 가 그 주소 하나로 접힌다. 그런 배포는
 * `TRUSTED_CLIENT_IP_HEADER` 에 **가장 가까운 프록시가 덮어쓰는**(덧붙이지 않는) 헤더 이름을
 * 준다. 프록시가 손대지 않고 통과시키는 헤더를 고르면 우회 요청이 그 값을 고른다.
 *
 * **세 후보 모두 `net.isIP` 를 지나야 한다.** proxy-addr 는 XFF 토큰을 검증 없이 돌려주므로
 * 검증하지 않으면 `req.ip` 가 임의 길이 · 임의 문자열이 된다(그 값을 키로 쓰는 맵의 건수 상한은
 * 바이트를 묶지 못한다). 그래서 `req.ip` 는 주소이거나 `undefined` 다.
 *
 * **위상 표본.** 위 모델이 맞는지는 코드가 아니라 배포 환경의 사실이다. 그래서 프로세스마다
 * 프록시 헤더를 실은 처음 `CLIENT_IP_TOPOLOGY_SAMPLES` 개 요청에 대해 신뢰 경로의 **모양**을
 * Info(`client-ip topology sample`)로 남긴다 — 헤더 이름 · 출처 종류 · XFF 홉 수 · 같음 여부 ·
 * IPv6 여부뿐이고 **주소는 남기지 않는다**. 배포 뒤 이 줄로 `req.ip` 가 클라이언트인지
 * 프록시인지 확인한다(예: `trustedEqualsXffRightmost: true` + `xffHops > 1` 이면 프록시로 접힌 것).
 *
 * 루프백 게이트(`/__kusto/metrics`, `/api/schema`)는 `req.ip` 가 아니라 소켓 피어만 본다 —
 * 명시된 신뢰 헤더도 우회 요청이 고를 수 있기 때문이다.
 */

/** 주소면 공백을 걷은 값, 아니면 `undefined`. `isIP` 는 0(아님) · 4 · 6 을 돌려준다. */
const isAddress = (ip?: string): string | undefined => {
    if (typeof ip !== 'string') return undefined;
    const t = ip.trim();
    return t !== '' && isIP(t) !== 0 ? t : undefined;
};

/**
 * IP 정규화 (IPv6 매핑된 IPv4 처리)
 * ::ffff:192.168.1.1 -> 192.168.1.1
 */
const normalizeIp = (ip: string): string => {
    if (!ip) return '';
    const mappedIpv4Match = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
    // 캡처 그룹은 매치 시 항상 채워진다 — 두 번째 조건은 타입 좁히기용.
    if (mappedIpv4Match && mappedIpv4Match[1] !== undefined) {
        return mappedIpv4Match[1];
    }
    return ip;
};

/** 헤더 값 하나. 같은 이름이 배열로 오면 첫 값이다. */
const firstHeader = (headers: Request['headers'], name: string): string | undefined => {
    const raw = headers[name];
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === 'string' ? v : undefined;
};

// ── 위상 표본 ──────────────────────────────────────────────────────────────

/** 프로세스마다 남기는 위상 표본 수. */
export const CLIENT_IP_TOPOLOGY_SAMPLES = 5;

/** `req.ip` 를 채운 분기. `'none'` 은 어느 출처도 주소가 아니었다는 뜻이다. */
export type TrustedIpSource = 'header' | 'trust-proxy' | 'socket' | 'none';

/** 표본 한 건. **주소가 들어갈 자리가 없다** — 이름 · 종류 · 개수 · 참거짓뿐이다. */
export interface ClientIpTopologySample {
    /** 이 프로세스에서 몇 번째 표본인가(1부터). */
    sample: number;
    /** `TRUSTED_CLIENT_IP_HEADER` 로 명시된 헤더 이름. 없으면 `null`. */
    trustedHeader: string | null;
    /** `req.ip` 를 채운 분기. 헤더를 명시한 배포에서 `'header'` 가 아니면 그 헤더가 오지 않은 것이다. */
    trustedSource: TrustedIpSource;
    /** `req.ip` 가 IPv6 인가. `req.ip` 가 없으면 `null`. */
    trustedIsIPv6: boolean | null;
    /** `X-Forwarded-For` 의 항목 수. 없으면 0. */
    xffHops: number;
    /** `req.ip` 가 XFF 의 가장 왼쪽 항목과 같은가. 둘 중 하나가 없으면 `null`. */
    trustedEqualsXffLeftmost: boolean | null;
    /** `req.ip` 가 XFF 의 가장 오른쪽 항목과 같은가. 둘 중 하나가 없으면 `null`. */
    trustedEqualsXffRightmost: boolean | null;
    xRealIpPresent: boolean;
    cfPresent: boolean;
    /** `X-Real-IP` 와 `CF-Connecting-IP` 가 같은가. 둘 중 하나가 없으면 `null`. */
    xRealEqualsCf: boolean | null;
    /** `CF-Connecting-IP` 가 IPv6 인가. 없으면 `null`. */
    cfIsIPv6: boolean | null;
}

export type ClientIpTopologyProbe = (
    headers: Request['headers'],
    trusted: string | undefined,
    trustedHeader: string | null,
    source: TrustedIpSource,
) => void;

/** 비교용 정규형 — `req.ip` 와 같은 규칙(공백을 걷고 `::ffff:` 를 벗긴다). */
const comparable = (v: string | undefined): string | undefined => {
    if (v === undefined) return undefined;
    const t = v.trim();
    return t === '' ? undefined : normalizeIp(t);
};

const sameOrNull = (a: string | undefined, b: string | undefined): boolean | null =>
    a === undefined || b === undefined ? null : a === b;

/**
 * 표본을 남기는 함수를 만든다. 프록시 헤더(`x-real-ip` · `cf-connecting-ip` · `x-forwarded-for`)가
 * 하나도 없는 요청은 세지 않는다(로컬 요청이 상한을 다 쓰지 않게). 처음 `limit` 건 뒤로는 아무것도
 * 하지 않는다. **던지지 않는다** — 진단이 요청을 죽이면 안 된다(`sink` 가 던져도 삼킨다).
 */
export function createClientIpTopologyProbe(
    limit: number,
    sink: (sample: ClientIpTopologySample) => void,
): ClientIpTopologyProbe {
    let taken = 0;
    return (headers, trusted, trustedHeader, source) => {
        if (taken >= limit) return;
        try {
            const xReal = comparable(firstHeader(headers, 'x-real-ip'));
            const cf = comparable(firstHeader(headers, 'cf-connecting-ip'));
            const xff = (firstHeader(headers, 'x-forwarded-for') ?? '')
                .split(',')
                .map(comparable)
                .filter((v): v is string => v !== undefined);
            if (xReal === undefined && cf === undefined && xff.length === 0) return;

            taken += 1;
            const t = comparable(trusted);
            sink({
                sample: taken,
                trustedHeader,
                trustedSource: source,
                trustedIsIPv6: t === undefined ? null : isIP(t) === 6,
                xffHops: xff.length,
                trustedEqualsXffLeftmost: sameOrNull(t, xff[0]),
                trustedEqualsXffRightmost: sameOrNull(t, xff[xff.length - 1]),
                xRealIpPresent: xReal !== undefined,
                cfPresent: cf !== undefined,
                xRealEqualsCf: sameOrNull(xReal, cf),
                cfIsIPv6: cf === undefined ? null : isIP(cf) === 6,
            });
        } catch {
            /* 진단이 요청을 죽이지 않는다 */
        }
    };
}

const topologyProbe = createClientIpTopologyProbe(CLIENT_IP_TOPOLOGY_SAMPLES, (sample) =>
    log.Info('client-ip topology sample', sample),
);

/**
 * 클라이언트 IP 미들웨어 — 파일 머리의 신뢰 모델대로 `req.ip` 를 다시 정하고,
 * 디버깅용 `req.clientIpInfo` 를 남긴다.
 */
export const clientIpMiddleware = (req: Request, res: Response, next: NextFunction) => {
    const originalIp = req.ip;
    const socketIp = req.socket?.remoteAddress;

    // 배포가 명시한 신뢰 헤더 하나. 미설정이 기본이다(헤더 불신).
    const trustedHeaderName = (process.env.TRUSTED_CLIENT_IP_HEADER ?? '').trim().toLowerCase();
    const trustedHeader = trustedHeaderName === '' ? null : trustedHeaderName;
    const trustedHeaderIp =
        trustedHeader === null ? undefined : isAddress(firstHeader(req.headers, trustedHeader));

    // 신뢰 헤더 → trust proxy 값 → 소켓 피어. 세 분기 전부 `isAddress` 를 지난다.
    const fromTrustProxy = isAddress(originalIp);
    const fromSocket = isAddress(socketIp);
    const trustedRaw = trustedHeaderIp ?? fromTrustProxy ?? fromSocket;
    const trustedSource: TrustedIpSource =
        trustedHeaderIp !== undefined
            ? 'header'
            : fromTrustProxy !== undefined
              ? 'trust-proxy'
              : fromSocket !== undefined
                ? 'socket'
                : 'none';
    const trustedIp = trustedRaw ? normalizeIp(trustedRaw) : undefined;

    // req.ip를 오버라이드 (getter로 재정의)
    Object.defineProperty(req, 'ip', {
        get: () => trustedIp,
        configurable: true,
        enumerable: true,
    });

    // 디버깅/로깅용. 보안 판정에 쓸 값은 `req.ip`(= `trusted`)다.
    // `headers` 는 요청자가 보낸 **원문**이다 — 해석하지 않고, 판정에 쓰지 말 것.
    Object.defineProperty(req, 'clientIpInfo', {
        value: {
            trusted: trustedIp,
            trustedHeader,
            original: originalIp,
            socket: socketIp,
            headers: {
                'cf-connecting-ip': req.headers['cf-connecting-ip'],
                'true-client-ip': req.headers['true-client-ip'],
                'x-real-ip': req.headers['x-real-ip'],
                'x-forwarded-for': req.headers['x-forwarded-for'],
            },
        },
        configurable: true,
        enumerable: true,
    });

    topologyProbe(req.headers, trustedIp, trustedHeader, trustedSource);

    next();
};

export default clientIpMiddleware;
