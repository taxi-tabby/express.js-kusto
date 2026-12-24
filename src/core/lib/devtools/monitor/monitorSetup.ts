import { Express, Request, Response, NextFunction } from 'express';
import { monitorEventLoopDelay, IntervalHistogram } from 'perf_hooks';
import { log } from '@ext/winston';
import { prismaManager } from '@lib/data/database/prismaManager';
import { RepositoryManager } from '@lib/data/database/repositoryManager';
import { isDevelopmentEnvironment } from '@lib/config/environmentLoader';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';
import { MetricsCollector } from './metricsCollector';
import { monitorMiddleware } from './monitorMiddleware';
import { MonitorSnapshot, DatabaseStatus, MONITOR_PATH } from './monitorTypes';

/**
 * `kusto monitor` 서버측 — 메트릭 수집 미들웨어 + 스냅샷 엔드포인트(/__kusto/metrics).
 *
 * dev 전용 + localhost 전용. NODE_ENV=development 가 아니면 비활성, 비-로컬 접근은 거부한다.
 * Core 가 초기화 시 registerMonitor 를 호출한다.
 */

/** Core 가 제공하는 컨텍스트(서버 바인딩/준비상태/라우트 수). */
export interface MonitorContext {
    host: string;
    port: number;
    /** Core.getReadiness 를 모니터 형태로 adapt 한 값(상세 타입 결합 회피). */
    getReadiness: () => { ready: boolean; degraded?: string | undefined };
    getRouteCount: () => number;
}

/** 프록시나 터널이 요청에 붙이는 헤더 */
const FORWARDING_HEADERS = [
    'forwarded',
    'via',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-real-ip',
    'cf-connecting-ip',
    'true-client-ip',
];

// CPU% / event-loop lag 계산용 모듈 상태(스냅샷 간 델타).
let elMonitor: IntervalHistogram | undefined;
let lastCpu: NodeJS.CpuUsage | undefined;
let lastCpuAt = 0;

/** NODE_ENV 가 정확히 development 일 때만 모니터 활성 (staging · test · 미설정은 꺼짐). */
export function isMonitorEnabled(): boolean {
    return isDevelopmentEnvironment();
}

/**
 * 요청이 루프백(로컬호스트)에서 온 것인지 — 신뢰할 수 없는 프록시 헤더(req.ip/X-Forwarded-For)가
 * 아니라 실제 TCP 피어 주소(req.socket.remoteAddress)만 본다.
 *
 * 주의: trust proxy 가 켜지면(Core 단독 기본은 꺼짐이지만, 프레임워크 진입점 `src/index.ts` 는
 * `TRUST_PROXY=false` 가 아니면 켠다) req.ip 는 클라이언트가 보낸 XFF 에서 파생될 수 있으므로, req.ip 로 게이트를 걸면 원격
 * 클라이언트가 `X-Forwarded-For: 127.0.0.1` 로 우회할 수 있다. `TRUSTED_CLIENT_IP_HEADER` 를
 * 명시한 배포에서도 req.ip 는 그 헤더에서 오므로 같은 이유로 게이트에 쓸 수 없다.
 * 따라서 raw 소켓 주소만 정확히(exact) 비교한다(substring/endsWith 금지).
 *
 * 같은 호스트의 리버스 프록시를 거친 원격 요청도 소켓 피어는 루프백이므로, 프록시가 남기는 헤더가
 * 하나라도 있으면 로컬이 아니다. 로컬에서 직접 부르는 도구는 이 헤더를 보내지 않는다.
 */
export function isLocalRequest(req: Pick<Request, 'socket' | 'headers'>): boolean {
    if (FORWARDING_HEADERS.some((name) => req.headers?.[name] !== undefined)) return false;
    const ra = req.socket?.remoteAddress || '';
    return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
}

function buildDatabases(): DatabaseStatus[] {
    try {
        const status = prismaManager.getStatus();
        return status.databases.map((d) => ({
            name: d.name,
            connected: d.connected,
            provider: safe(() => prismaManager.getProviderForDatabase(d.name), 'unknown'),
            reconnectAttempts: safe(() => prismaManager.getReconnectionAttempts(d.name), 0),
        }));
    } catch {
        return [];
    }
}

function safe<T>(fn: () => T, fallback: T): T {
    try {
        return fn();
    } catch {
        return fallback;
    }
}

/** event-loop 지연을 재는 타이머의 주기(ms) */
const LAG_RESOLUTION_MS = 20;
/** Windows 의 타이머는 이 간격(ms)의 눈금에서만 깨어난다. */
const WINDOWS_TIMER_TICK_MS = 15.625;

/**
 * 히스토그램(ns)에서 지연의 평균 · 최대(ms)를 구한다. 히스토그램은 지연이 아니라 표본 사이의 간격 전체를
 * 담으므로, 막히지 않았을 때의 간격을 뺀다.
 */
export function eventLoopLag(
    histogram: Pick<IntervalHistogram, 'mean' | 'max'>,
    platform: NodeJS.Platform = process.platform,
): { meanMs: number; maxMs: number } {
    const idleMs =
        platform === 'win32'
            ? Math.ceil(LAG_RESOLUTION_MS / WINDOWS_TIMER_TICK_MS) * WINDOWS_TIMER_TICK_MS
            : LAG_RESOLUTION_MS;
    // 표본이 없으면 mean 은 NaN 이다.
    const lagMs = (ns: number): number => round1(Math.max(0, (ns || 0) / 1e6 - idleMs));
    return { meanMs: lagMs(histogram.mean), maxMs: lagMs(histogram.max) };
}

/** 전체 스냅샷 조립(producer). */
export function buildSnapshot(ctx: MonitorContext): MonitorSnapshot {
    const mem = process.memoryUsage();

    // CPU%: 직전 표본과의 델타를 wall-clock 대비로 환산(단일 코어 기준 %).
    const nowMs = Date.now();
    let cpuPercent = 0;
    if (lastCpu && lastCpuAt) {
        const diff = process.cpuUsage(lastCpu); // microseconds since lastCpu
        const elapsedMs = nowMs - lastCpuAt;
        if (elapsedMs > 0) {
            cpuPercent = Math.round(((diff.user + diff.system) / 1000 / elapsedMs) * 100);
        }
    }
    lastCpu = process.cpuUsage();
    lastCpuAt = nowMs;

    // event-loop lag: 읽고 나면 리셋해 폴링 사이의 값만 남긴다.
    const lag = elMonitor ? eventLoopLag(elMonitor) : { meanMs: 0, maxMs: 0 };
    elMonitor?.reset();

    const readiness = safe(() => ctx.getReadiness(), { ready: false } as {
        ready: boolean;
        degraded?: string | undefined;
    });
    const repoCount = safe(() => RepositoryManager.getInstance().getStatus().repositoryCount, 0);
    const injCount = safe(
        () => Object.keys(DependencyInjector.getInstance().getInjectedModules() || {}).length,
        0,
    );

    return {
        ts: nowMs,
        app: {
            env: process.env.NODE_ENV || 'development',
            host: ctx.host,
            port: ctx.port,
            ready: readiness.ready,
            degraded: readiness.degraded,
            routeCount: safe(() => ctx.getRouteCount(), 0),
            repositoryCount: repoCount,
            injectableCount: injCount,
            flags: {
                autoDocs: process.env.AUTO_DOCS === 'true',
                schemaApi: process.env.ENABLE_SCHEMA_API === 'true',
            },
        },
        process: {
            pid: process.pid,
            nodeVersion: process.version,
            uptimeSec: Math.round(process.uptime()),
            memory: {
                rss: mem.rss,
                heapUsed: mem.heapUsed,
                heapTotal: mem.heapTotal,
                external: mem.external,
            },
            cpuPercent,
            eventLoopLag: lag,
        },
        requests: MetricsCollector.instance().snapshot(),
        databases: buildDatabases(),
    };
}

function round1(n: number): number {
    return Math.round(n * 10) / 10;
}

/**
 * 모니터를 Express 앱에 등록한다(dev 전용).
 * - 메트릭 수집 미들웨어(모든 라우트보다 먼저)
 * - /__kusto/metrics 스냅샷 엔드포인트(localhost 전용)
 */
export function registerMonitor(app: Express, ctx: MonitorContext): void {
    if (!isMonitorEnabled()) return;

    // event-loop 지연 히스토그램 시작(1회).
    if (!elMonitor) {
        elMonitor = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
        elMonitor.enable();
    }
    // CPU 기준 표본 초기화.
    lastCpu = process.cpuUsage();
    lastCpuAt = Date.now();

    app.use(monitorMiddleware);

    app.get(MONITOR_PATH, (req: Request, res: Response, _next: NextFunction) => {
        if (!isLocalRequest(req)) {
            res.status(403).json({ error: 'monitor endpoint is localhost-only' });
            return;
        }
        res.json(buildSnapshot(ctx));
    });

    log.Debug(`Monitor endpoint enabled at ${MONITOR_PATH} (dev, localhost-only)`);
}

/** 테스트 정리용 — event-loop 히스토그램 비활성화 + 모듈 상태 리셋(열린 핸들 제거). */
export function stopMonitor(): void {
    if (elMonitor) {
        elMonitor.disable();
        elMonitor = undefined;
    }
    lastCpu = undefined;
    lastCpuAt = 0;
}
