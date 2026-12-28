import { Express } from 'express';
import express from 'express';
import { Server } from 'http';
import * as path from 'path';
import { log } from '@ext/winston';
import { getElapsedTimeInString } from '@ext/util';
import { ejsViewEngine } from '@lib/http/views/ejs';
import type { StaticOptions } from '@lib/http/routing/expressRouter';
import loadRoutes from '@lib/http/routing/loadRoutes_V6_Clean';
import expressApp from '@core/bootstrap/expressAppSingleton';
import { DocumentationGenerator } from '@lib/devtools/documentation/documentationGenerator';
import { StaticFileMiddleware } from '@lib/devtools/documentation/staticFileMiddleware';
import { prismaManager } from '@lib/data/database/prismaManager';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';
import { repositoryManager } from '@lib/data/database/repositoryManager';
import { isDevelopmentEnvironment } from '@lib/config/environmentLoader';
import { SchemaApiSetup } from '@lib/devtools/schema-api/schemaApiSetup';
import { registerMonitor } from '@lib/devtools/monitor/monitorSetup';
import { kustoInitMiddleware, globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';
import { clientIpMiddleware } from '@lib/http/routing/clientIpMiddleware';
import { ErrorHandler } from '@lib/http/errors/errorHandler';
import loadExtensions from '@lib/extensions/loadExtensions';
import { extensionRegistry } from '@lib/extensions/extensionRegistry';
import type { ExtensionInitContext } from '@lib/extensions/extensionTypes';

export interface CoreConfig {
    basePath?: string;
    routesPath?: string;
    viewsPath?: string;
    viewEngine?: string;
    port?: number;
    host?: string;
    trustProxy?: boolean;
    /** `public` 폴더를 제공하는 `express.static` 의 옵션. 예: `{ maxAge: '1h' }` */
    publicOptions?: Omit<StaticOptions, 'path'> | undefined;
}

/**
 * 서버 바인딩 기본값(port/host)을 `process.env` 에서 해석한다.
 *
 * 부트스트랩 설정 중복 제거: 이전에는 동일한 fallback('3000'/'0.0.0.0')이
 * `Core.getDefaultConfig()` 와 `src/index.ts` 양쪽에 각각 하드코딩되어 있었다.
 * 이 함수가 단일 출처가 되어 양쪽에서 호출된다.
 *
 * 주의: 호출 시점의 `process.env` 를 그대로 읽으므로, 호출 타이밍별 결과는
 * 기존 코드와 동일하다(index.ts 는 .env 로드 이후, Core 기본값은 로드 이전).
 */
export function resolveServerDefaults(): { port: number; host: string } {
    return {
        port: parseInt(process.env.PORT || '3000'),
        host: process.env.HOST || '0.0.0.0',
    };
}

/** 서버 하나의 진행 중 응답 — `Core.drain()` 이 기다리는 대상. */
interface ServerTraffic {
    /** 응답이 아직 `close` 되지 않은 요청 수 */
    inFlight: number;
    /** 드레인이 시작됐는가 — 그 뒤에 도착한 요청의 응답은 `Connection: close` 를 단다. */
    draining: boolean;
    /** 드레인 중 `inFlight` 가 0 이 되면 부를 콜백 */
    onZero?: (() => void) | undefined;
}

export class Core {
    private static instance: Core;
    private _app: Express;
    private _server?: Server | undefined;
    private _config: Required<CoreConfig>;
    private _isInitialized = false;
    // P0-1: DB 연결 실패는 서버리스 lazy-reconnect 를 위해 부팅을 막지 않되(non-fatal),
    // degraded 상태로 기록하여 /healthz 와 health status 가 정직하게 노출하도록 한다.
    private _degraded: { prisma?: string } = {};

    private constructor() {
        this._app = expressApp.getApp();
        this._config = this.getDefaultConfig();
    }

    public static getInstance(): Core {
        if (!Core.instance) {
            Core.instance = new Core();
        }
        return Core.instance;
    }

    private getDefaultConfig(): Required<CoreConfig> {
        const basePath = process.env.CORE_APP_BASEPATH || './app';
        const { port, host } = resolveServerDefaults();
        return {
            basePath,
            routesPath: `${basePath}/routes`,
            viewsPath: `${basePath}/views`,
            viewEngine: 'ejs',
            port,
            host,
            trustProxy: process.env.TRUST_PROXY === 'true',
            publicOptions: {},
        };
    }

    /**
     * Initialize the core with custom configuration
     */
    public async initialize(customConfig?: Partial<CoreConfig>): Promise<Core> {
        if (this._isInitialized) {
            if (process.env.NODE_ENV === 'development') {
                log.Debug('Core is already initialized');
            }
            return this;
        }

        // Merge custom config with defaults
        if (customConfig) {
            this._config = { ...this._config, ...customConfig };
        }

        // Initialize PrismaManager before setting up routes
        await this.initializePrismaManager();

        // Initialize Repository Manager
        await this.initializeRepositoryManager();

        // Initialize Dependency Injector
        await this.initializeDependencyInjector();

        await this.loadExtensions(); // 확장 발견 + 라우터 메서드 prototype 등록 — 라우트보다 먼저
        this.setupExpress();
        this.setupCoreMiddleware(); // 프레임워크 필수(req.kusto 주입 + clientIp) — 라우트보다 먼저
        await this.runExtensionInit(); // 확장 onInit(미들웨어/정적/서비스) — 라우트보다 먼저
        this.setupMonitor(); // dev 모니터(메트릭 미들웨어 + /__kusto/metrics) — 라우트보다 먼저
        this.setupHealthCheck(); // /healthz readiness (글로벌 라우트보다 먼저)
        // 개발용 엔드포인트도 라우트보다 먼저 — 앱의 NOTFOUND 라우트가 뒤에 오는 경로를 모두 가로챈다.
        this.setupDocumentationRoutes();
        SchemaApiSetup.registerSchemaApi(this._app, '/api/schema');
        await this.loadRoutes(); // await: 전역 에러 핸들러보다 라우트가 먼저 등록되도록 보장
        this.setupViews();

        // 전역 에러 핸들러(4-arg)를 가장 마지막에 마운트(모든 라우트/미들웨어 에러 포착).
        this._app.use(globalErrorMiddleware);

        this._isInitialized = true;
        if (process.env.NODE_ENV === 'development') {
            log.Info('Core initialized successfully', { config: this._config });
        }

        return this;
    }
    private setupExpress(): void {
        // Set trust proxy
        this._app.set('trust proxy', this._config.trustProxy ? 1 : 0);
        // 진입점(src/index.ts)은 TRUST_PROXY 가 'false' 가 아니면 trust proxy 를 켠다 — 즉 미설정이면
        // 켜진다. 직접 노출된 호스트에서 그대로 두면 요청자가 X-Forwarded-For 로 req.ip 를 고른다.
        // 그 결정이 기본값으로 내려졌다는 사실을 부팅 때 한 번 알린다(설정하면 사라진다).
        if (this._config.trustProxy === true && (process.env.TRUST_PROXY ?? '').trim() === '') {
            log.Warn(
                'TRUST_PROXY is not set; trusting one proxy hop for req.ip. Set TRUST_PROXY=true behind a proxy or TRUST_PROXY=false on directly exposed hosts.',
            );
        }

        // Express 5 의 기본 query parser 는 'simple'(node:querystring)이라 `filter[name_like]=a` 가
        // `{ 'filter[name_like]': 'a' }` 처럼 평평한 키로 남는다. CRUD 의 JSON:API 쿼리
        // (`filter[...]`/`page[...]`/`fields[...]`)와 `*_VALIDATED` 의 중첩 query 는 qs 의
        // 중첩 객체를 전제로 하므로 Express 4 의 기본값('extended', qs)을 유지한다.
        this._app.set('query parser', 'extended');

        // Express 는 등록되지 않은 확장자를 같은 이름의 npm 패키지에서 찾는다. 확장의 onInit 이 다른 엔진으로
        // 바꿀 수 있도록 그보다 먼저 등록한다.
        this._app.engine('ejs', ejsViewEngine(this._app));

        // JSON parsing middleware is handled by global middleware.ts
        // No need to add express.json() here as it's already in src/app/routes/middleware.ts

        // Serve static files from public directory
        // In webpack build environment, use dist/public, otherwise use public
        const publicPath =
            process.env.WEBPACK_BUILD === 'true'
                ? path.join(__dirname, 'public') // dist/public in build environment
                : path.join(process.cwd(), 'public'); // public in development
        this._app.use(express.static(publicPath, this._config.publicOptions));

        // Serve development static files when AUTO_DOCS=true
        this._app.use(StaticFileMiddleware.serveStaticFiles());

        if (process.env.NODE_ENV === 'development') {
            log.Debug('Express app configured', {
                trustProxy: this._config.trustProxy,
                staticPath: publicPath,
            });
        }
    }

    /**
     * 확장 발견 + 적용. `src/app/extensions/` 의 활성화 파일을 로드해 라우터 메서드를
     * ExpressRouter prototype 에 등록하고, onInit/onBuild 훅을 레지스트리에 모은다.
     * 라우트 로드보다 먼저 호출되어야 한다(route.ts 가 확장 메서드를 쓸 수 있도록).
     */
    private async loadExtensions(): Promise<void> {
        try {
            const loaded = loadExtensions();
            if (loaded.length > 0) {
                log.Route(`Extensions registered: ${loaded.map((e) => e.name).join(', ')}`);
            }
        } catch (error) {
            log.Error('Failed to load extensions', { error });
            throw error;
        }
    }

    /** 등록된 확장의 onInit 훅을 실행한다(Express 설정 후, 라우트 등록 전). */
    private async runExtensionInit(): Promise<void> {
        const ctx: ExtensionInitContext = {
            app: this._app,
            config: this._config,
            registerMiddleware: (mw) => {
                this._app.use(mw);
            },
            log,
        };
        await extensionRegistry.runInit(ctx);
        log.outputsReady(); // 로그 출력은 onInit 에서 더한다(log.addOutput)
    }

    private async loadRoutes(): Promise<void> {
        const startTime = process.hrtime();

        try {
            // loadRoutes 는 async(동적 라우트맵 await) 다. await 하지 않으면 라우트/정책 미들웨어가
            // 이후 microtask 에 등록되어, 동기 본문에서 마운트한 전역 에러 핸들러보다 *뒤*에 깔린다
            // (에러 핸들러가 라우트 에러를 못 잡는 회귀). await 로 등록 순서를 보장한다.
            await loadRoutes(this._app, this._config.routesPath);
            const elapsed = process.hrtime(startTime);
            log.Route(`Routes loaded successfully: ${getElapsedTimeInString(elapsed)}`);
        } catch (error) {
            log.Error('Failed to load routes', { error, routesPath: this._config.routesPath });
            throw error;
        }
    }

    private setupViews(): void {
        this._app.set('view engine', this._config.viewEngine);
        // webpack 은 `src/app/views` 를 번들 옆 `views/` 로 복사한다. dist 만 배포하면 설정 경로
        // (`./src/app/views`)는 없으므로 번들 쪽을 먼저 찾는다.
        const views =
            process.env.WEBPACK_BUILD === 'true'
                ? [path.join(__dirname, 'views'), this._config.viewsPath]
                : this._config.viewsPath;
        this._app.set('views', views);

        log.Debug('Views configured', { engine: this._config.viewEngine, views });
    }

    private setupDocumentationRoutes(): void {
        const isDevelopment = isDevelopmentEnvironment();
        const autoDocsEnabled = process.env.AUTO_DOCS === 'true';

        if (!isDevelopment || !autoDocsEnabled) {
            log.Debug('Documentation routes disabled', {
                isDevelopment,
                autoDocsEnabled,
            });
            return;
        }

        // HTML 문서 페이지
        this._app.get('/docs', (req, res) => {
            try {
                const html = DocumentationGenerator.generateHTMLDocumentation();
                res.type('html').send(html);
            } catch (error) {
                log.Error('Failed to generate documentation HTML', { error });
                res.status(500).json({ error: 'Failed to generate documentation' });
            }
        });

        // OpenAPI JSON 스펙
        this._app.get('/docs/openapi.json', (req, res) => {
            try {
                const spec = DocumentationGenerator.generateOpenAPISpec();
                res.json(spec);
            } catch (error) {
                log.Error('Failed to generate OpenAPI spec', { error });
                res.status(500).json({ error: 'Failed to generate OpenAPI specification' });
            }
        });

        // 개발 정보 페이지
        this._app.get('/docs/dev', (req, res) => {
            try {
                const devInfo = DocumentationGenerator.generateDevInfoPage();
                res.type('html').send(devInfo);
            } catch (error) {
                log.Error('Failed to generate dev info', { error });
                res.status(500).json({ error: 'Failed to generate development info' });
            }
        });

        log.Debug('Documentation routes enabled at /docs');
    }

    /** `shutdown()` 이 불린 횟수. 부팅 중에 바뀌면 `start()` 가 서버를 켜지 않는다. */
    public shutdownCount = 0;

    /**
     * Start the server
     * @param since 부팅을 시작할 때의 `shutdownCount`. `initialize()` 를 따로 부른 쪽이 그 전의 값을 넘긴다.
     */
    public async start(
        port?: number,
        host?: string,
        since: number = this.shutdownCount,
    ): Promise<Server> {
        if (this._server) {
            log.Debug('Server is already running');
            return this._server;
        }

        // 초기화 없이 직접 start 가 호출되면, listen 전에 반드시 초기화를 끝낸다.
        // (await 없이 진행하면 라우트/healthz 등록 전에 서버가 listen 하는 race 가 생긴다.)
        if (!this._isInitialized) {
            await this.initialize();
        } else if (!prismaManager.getStatus().initialized) {
            // stop() 이 DB 연결을 끊었다 — 라우트와 repository 는 남아 있으므로 연결만 다시 만든다.
            await this.initializePrismaManager();
        }
        if (since !== this.shutdownCount) throw new Error('Shut down before the server started');

        const serverPort = port || this._config.port;
        const serverHost = host || this._config.host;

        return new Promise<Server>((resolve, reject) => {
            // Express 5 의 `app.listen` 은 listen 오류(EADDRINUSE 등)를 같은 콜백의 인자로 넘긴다 —
            // Express 4 처럼 콜백을 '성공' 으로만 읽으면 포트 점유 시에도 성공 로그를 찍고 resolve 한다.
            const server: Server = this._app.listen(serverPort, serverHost, (error?: Error) => {
                if (error) {
                    log.Error('Server failed to start', {
                        error,
                        port: serverPort,
                        host: serverHost,
                    });
                    // 실패한 서버를 붙들지 않는다 — 그래야 start() 를 다시 부를 수 있다.
                    if (this._server === server) this._server = undefined;
                    reject(error);
                    return;
                }
                // **Node's 5s keep-alive default is wrong behind a reverse proxy.**
                //
                // Almost every deployment of this framework sits behind one (a load balancer, a
                // PaaS edge, nginx). Those proxies pool connections to the app and reuse them.
                // If the app closes an idle connection first, there is a window where the proxy
                // writes a request onto a socket the app has already decided to close: the client
                // sees a transport-level failure, not an HTTP status. Browsers do not retry a
                // POST, so it surfaces to the user as "the request was not sent".
                //
                // The remedy is the one AWS documents for ALB and every proxy vendor repeats:
                // **the app's keep-alive must outlive the proxy's idle timeout**, so the proxy is
                // always the side that closes. 65s clears the common 60s proxy defaults.
                // `headersTimeout` must stay above `keepAliveTimeout` or Node ends connections
                // while headers are still arriving on a reused socket.
                //
                // Both are overridable per deployment; the point of the defaults is that a
                // consumer who configures nothing does not inherit a race.
                const timeouts = resolveServerTimeouts();
                server.keepAliveTimeout = timeouts.keepAliveTimeout;
                server.headersTimeout = timeouts.headersTimeout;
                // listen 이후의 서버 오류는 기동 실패가 아니다 — 기록만 한다. (Express 가 건 1회용
                // 'error' 리스너는 listen 시점용이라, 리스너가 없으면 이후 오류가 프로세스를 죽인다.)
                server.on('error', (runtimeError) => {
                    log.Error('Server error', { error: runtimeError });
                });
                log.Info('Server started successfully', {
                    port: serverPort,
                    host: serverHost,
                    environment: process.env.NODE_ENV || 'development',
                    keepAliveTimeout: server.keepAliveTimeout,
                    headersTimeout: server.headersTimeout,
                });
                resolve(server);
            });
            this._server = server;

            // 진행 중 응답을 센다 — `drain()` 이 기다리는 대상이다(그 메서드 주석).
            this.trackInFlight(server);
        });
    }

    /**
     * Stop the server gracefully
     */
    public async stop(): Promise<void> {
        // Prisma 는 서버 유무와 무관하게 끊는다 — `drain()` 이 서버를 닫으며 `_server` 를 비운 뒤
        // `stop()` 을 부르는 것이 문서의 종료 순서다(`await app.drain(); await app.stop();`).
        // 서버가 없다고 일찍 돌아가면 DB 연결이 남는다. `disconnectAll()` 은 두 번 불려도 안전하다.
        try {
            log.Debug('Disconnecting Prisma Manager...');
            await prismaManager.disconnectAll();
            log.Debug('Prisma Manager disconnected successfully');
        } catch (error) {
            log.Error('Error disconnecting Prisma Manager', { error });
        }

        const server = this._server;
        if (!server) {
            log.Debug('Server is not running');
            return;
        }

        return new Promise((resolve) => {
            server.close(() => {
                log.Info('Server stopped gracefully');
                if (this._server === server) this._server = undefined;
                resolve();
            });
        });
    }

    // ── 종료 드레인 ─────────────────────────────────────────────────
    //
    // 아래 필드들은 `drain()` 전용 상태라 그 메서드 곁에 둔다. 클래스 머리로 올리지 않는다 —
    // 이 파일의 `initialize()` · `setupExpress()` 위쪽 줄 번호를 인용하는 주석이 있을 수 있어,
    // 클래스 머리에 줄을 더하면 그 인용이 조용히 틀린다(core/bootstrap/AGENTS.md 「Shutdown drain」).

    /** 지금 서버의 진행 중 응답. 서버마다 새로 만든다 — 이전 서버의 늦은 `close` 가 섞이지 않게. */
    private _traffic: ServerTraffic = { inFlight: 0, draining: false };
    private _drainPromise?: Promise<boolean> | undefined;

    /**
     * 진행 중 응답을 센다. **서버 수준 리스너이고 Express 보다 앞이다**(`prependListener`) —
     * `express.static` 처럼 라우트보다 먼저 답하는 응답도 세어야 하고, 드레인 중에 도착한 요청에는
     * 응답이 시작되기 전에 `Connection: close` 를 달아야 하기 때문이다.
     */
    private trackInFlight(server: Server): void {
        // 새 서버는 새 드레인을 받는다(`restart()` 뒤에 `drain()` 을 부르는 경우).
        const traffic: ServerTraffic = { inFlight: 0, draining: false };
        this._traffic = traffic;
        this._drainPromise = undefined;
        server.prependListener('request', (_req, res) => {
            traffic.inFlight += 1;
            if (traffic.draining && !res.headersSent) res.setHeader('Connection', 'close');
            res.once('close', () => {
                traffic.inFlight -= 1;
                if (traffic.inFlight === 0) traffic.onZero?.();
            });
        });
    }

    /**
     * **종료 드레인.** 새 연결을 받지 않고, 진행 중 응답이 끝나기를 `graceMs` 까지 기다린다
     * (기본 `resolveShutdownDrainMs()` — `SHUTDOWN_DRAIN_MS`, 25초). 다 끝나면 `true`, 유예가
     * 지나 남은 연결을 끊었으면 `false` 로 풀린다. 서버가 없으면 바로 `true` 다. 두 번 불러도
     * 드레인은 하나다(같은 Promise).
     *
     * **풀리는 시점은 마지막 응답의 `close` 리스너가 전부 돈 뒤다** — 이 메서드의 계약이다.
     * `res.on('close')` 리스너 안에서 일하는 코드(예: 응답 바이트 계량)가 있을 수 있고,
     * 호출자는 풀린 뒤에 그 결과를 밀어 낸다(예: 버퍼 flush). 유예가 지나
     * 끊은 경우도 같다: 연결을 끊으면 진행 중이던 응답의 `close` 가 불리고(그래서 이미 나간
     * 바이트까지는 계량된다), 그것이 다 돈 뒤에 `false` 로 풀린다.
     *
     * **`stop()` 을 쓰지 않는 이유 셋.** ① 그것은 Prisma 를 **먼저** 끊는다 — 진행 중 응답과
     * 드레인 뒤의 마지막 적재가 DB 를 써야 한다. ② `server.close()` 콜백만 기다리고 상한이 없다.
     * ③ 그 콜백은 이 계약의 신호로 쓸 수 없다. keep-alive 연결은 응답이 끝나도 남아서
     * `keepAliveTimeout`(65초)까지 콜백이 오지 않고 — `close()` 뒤에 끝난 응답에도 Node 는
     * `Connection: keep-alive` 를 붙여 보낸다 — 연결을 강제로 끊으면 반대로 콜백이 **응답의
     * `close` 보다 먼저** 온다. 둘 다 Node 24 로 실측했다. 그래서 응답을 직접 센다.
     *
     * 수렴시키는 장치 둘: 드레인 중 도착한 요청의 응답은 `Connection: close` 를 달고(프록시가
     * 풀링해 둔 연결로 계속 보내도 응답 하나 뒤에 닫힌다), 진행 중이 0 이 되면 남은 유휴 연결을
     * 닫는다.
     *
     * **유예는 the platform's SIGTERM→SIGKILL window 보다 짧아야 한다.** 이 메서드의
     * 상한은 유예 + `FORCED_CLOSE_SETTLE_MS`(1초)이고, 창 안에는 그 뒤 호출자의 마무리(계량
     * flush)까지 들어야 한다. 창을 아는 배포 환경이라면 `SHUTDOWN_DRAIN_MS` 를 그 창에서 유도해 넣는다.
     */
    public drain(graceMs: number = resolveShutdownDrainMs()): Promise<boolean> {
        if (this._drainPromise) return this._drainPromise;
        const server = this._server;
        if (!server) return Promise.resolve(true);

        const traffic = this._traffic;
        traffic.draining = true;
        const startedAt = Date.now();
        log.Info('Draining HTTP server: no new connections, waiting for in-flight responses', {
            inFlight: traffic.inFlight,
            graceMs,
        });

        this._drainPromise = new Promise<boolean>((resolve) => {
            let forced = false;
            let settled = false;
            const timers: NodeJS.Timeout[] = [];
            const settle = (): void => {
                if (settled) return;
                settled = true;
                timers.forEach(clearTimeout);
                traffic.onZero = undefined;
                // 여기서 비워야 드레인 직후의 start() 가 닫히는 중인 서버를 돌려받지 않는다.
                if (this._server === server) this._server = undefined;
                // 남은 것은 응답이 없는 keep-alive 연결뿐이다. 닫아야 `server.close()` 가 끝난다.
                server.closeIdleConnections();
                const elapsedMs = Date.now() - startedAt;
                if (forced) {
                    log.Warn('Drain grace expired; cut the remaining connections', {
                        graceMs,
                        elapsedMs,
                        stillInFlight: traffic.inFlight,
                    });
                } else {
                    log.Info('HTTP server drained', { elapsedMs });
                }
                // 한 틱 미룬다 — 마지막 `close` 에 걸린 나머지 리스너가 다 돈 뒤에 풀리게.
                setImmediate(() => resolve(!forced));
            };

            traffic.onZero = settle;
            timers.push(
                setTimeout(() => {
                    forced = true;
                    // 남은 연결을 끊는다 → 진행 중 응답마다 `close` 가 불린다 → 0 이 되면 settle.
                    server.closeAllConnections();
                    // 소켓에 아직 붙지 않은 응답(파이프라인으로 줄 선 것)은 `close` 가 오지 않을 수
                    // 있다. 그래도 매달리지 않게 한 번 더 기다린 뒤 놓는다.
                    timers.push(setTimeout(settle, FORCED_CLOSE_SETTLE_MS));
                }, graceMs),
            );

            // 새 연결을 받지 않는다. 콜백은 마지막 연결이 닫힐 때 온다 — 이 Promise 의 신호가 아니다(위 ③).
            server.close();
            if (traffic.inFlight === 0) settle();
        });
        return this._drainPromise;
    }

    private _shutdownPromise?: Promise<void> | undefined;

    /**
     * 프로세스를 끝내기 전의 정리 전체: 진행 중인 요청과 확장의 일(`onShutdown`)이 끝나기를 함께 기다린
     * 다음 `stop()` 으로 DB 를 끊는다. 확장마다 종료 함수를 따로 두면 먼저 끝난 쪽이 프로세스를 끝내
     * 나머지가 잘리므로, 기다릴 것은 모두 여기에 모은다. 도는 동안 다시 불러도 같은 Promise 다.
     */
    public shutdown(graceMs: number = resolveShutdownDrainMs()): Promise<void> {
        this.shutdownCount += 1;
        this._shutdownPromise ??= this.finishAndStop(graceMs).finally(() => {
            this._shutdownPromise = undefined;
        });
        return this._shutdownPromise;
    }

    private async finishAndStop(graceMs: number): Promise<void> {
        // 드레인을 먼저 시작한다. 확장의 훅은 새 연결을 받지 않는 상태에서 돈다.
        const drained = this.drain(graceMs);
        await Promise.all([drained, extensionRegistry.runShutdown({ graceMs, drained, log })]);
        // 답이 없는 쿼리가 연결을 쥐고 있으면 DB 연결은 끝내 닫히지 않는다.
        let timer: NodeJS.Timeout | undefined;
        const limit = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
                log.Warn('The databases did not disconnect in time', { waitedMs: STOP_LIMIT_MS });
                resolve();
            }, STOP_LIMIT_MS);
        });
        await Promise.race([this.stop(), limit]);
        clearTimeout(timer);
    }

    /**
     * Restart the server
     */
    public async restart(port?: number, host?: string): Promise<Server> {
        await this.stop();
        return this.start(port, host);
    }

    /**
     * Get the Express app instance
     */
    public get app(): Express {
        return this._app;
    }

    /**
     * Get the HTTP server instance
     */
    public get server(): Server | undefined {
        return this._server;
    }

    /**
     * Get current configuration
     */
    public get config(): Required<CoreConfig> {
        return { ...this._config };
    }

    /**
     * Check if core is initialized
     */
    public get isInitialized(): boolean {
        return this._isInitialized;
    }

    /**
     * Check if server is running
     */
    public get isRunning(): boolean {
        return !!this._server;
    }

    /**
     * Initialize PrismaManager to handle multiple database connections
     */
    private async initializePrismaManager(): Promise<void> {
        this._degraded = {};
        try {
            log.Debug('Initializing Prisma Manager...');
            await prismaManager.initialize();

            const status = prismaManager.getStatus();
            log.Info('Prisma Manager initialization complete', {
                initialized: status.initialized,
                connectedDatabases: status.connectedDatabases,
                totalDatabases: status.totalDatabases,
                databases: status.databases,
            });
        } catch (error) {
            // P0-1: DB 연결 실패는 의도적으로 non-fatal 이다 (서버리스 lazy-reconnect 전제).
            // 단, 부팅을 green 으로 위장하지 않도록 degraded 상태로 기록한다 → /healthz 503.
            const message = error instanceof Error ? error.message : String(error);
            this._degraded.prisma = message;
            log.Error('Failed to initialize Prisma Manager', { error });
            log.Warn('Application will continue in DEGRADED mode (no database connections)');
        }
    }

    /**
     * Initialize Repository Manager to handle repository loading and management
     */
    private async initializeRepositoryManager(): Promise<void> {
        try {
            log.Debug('Initializing Repository Manager...');
            await repositoryManager.initialize();

            const status = repositoryManager.getStatus();
            log.Info('Repository Manager initialization complete', {
                initialized: status.initialized,
                repositoryCount: status.repositoryCount,
                repositories: status.repositories,
            });
        } catch (error) {
            // P0-1: 개별 repo 로드 실패도 매니저가 끝까지 모아 BootFailure 로 던진다.
            // 여기까지 올라온 throw 는 레지스트리/코드 결함이거나 그 BootFailure 이므로,
            // 부팅을 green 으로 위장하지 말고 fail-fast 한다 (요청 시점 500 대신 명확한 부팅 실패).
            log.Error('Failed to initialize Repository Manager — aborting startup', { error });
            throw error;
        }
    }

    /**
     * Initialize Dependency Injector to load injectable modules
     */
    private async initializeDependencyInjector(): Promise<void> {
        try {
            log.Debug('Initializing Dependency Injector...');
            await DependencyInjector.getInstance().initialize();
            log.Info('Dependency Injector initialization complete');
        } catch (error) {
            // P0-1: DI 컨테이너도 개별 모듈·미들웨어 실패를 모아 BootFailure 로 던진다.
            // 그것도 top-level throw 도 fail-fast 한다 — src/index.ts 가 BOOT REFUSED 로 끝낸다.
            log.Error('Failed to initialize Dependency Injector — aborting startup', { error });
            throw error;
        }
    }

    /**
     * 애플리케이션 readiness 상태를 계산한다 (P0-1).
     *
     * Repo/DI 초기화 실패는 부팅을 중단시키므로, 서버가 listen 중이라면 그 둘은 정상이다.
     * 따라서 degraded 여부는 DB 연결 상태(서버리스에서 의도적으로 tolerate 됨)에 달려 있다.
     *
     * 주의:
     * - 미생성(isGenerated=false) DB 폴더는 readiness 대상에서 제외한다 — 그렇지 않으면
     *   client 를 아직 generate 하지 않은 폴더 때문에 /healthz 가 영구 degraded 가 된다.
     * - 설정된 생성 DB 가 0개면(total=0) healthy 로 본다(DB 를 쓰지 않는 앱).
     * - 연결 상태는 마지막 확인(부팅, 재연결, `/healthz`) 결과다. 이 메서드는 쿼리를 보내지 않는다.
     * - prismaManager 는 개별 DB 연결 실패를 내부에서 흡수하므로, degraded 사유는
     *   주로 getStatus().databases 의 미연결 목록에서 도출한다(_degraded.prisma 는
     *   prismaManager.initialize() 전체가 throw 한 드문 경우에만 채워진다).
     */
    public getReadiness(): {
        ready: boolean;
        status: 'healthy' | 'degraded';
        prisma: {
            connected: number;
            total: number;
            unconnected: string[];
            error?: string | undefined;
        };
    } {
        const prismaStatus = prismaManager.getStatus();
        const generated = (prismaStatus.databases ?? []).filter((d) => d.generated);
        const total = generated.length;
        const connected = generated.filter((d) => d.connected).length;
        const unconnected = generated.filter((d) => !d.connected).map((d) => d.name);
        const dbDegraded = !!this._degraded.prisma || unconnected.length > 0;

        return {
            ready: !dbDegraded,
            status: dbDegraded ? 'degraded' : 'healthy',
            prisma: {
                connected,
                total,
                unconnected,
                error:
                    this._degraded.prisma ??
                    (unconnected.length
                        ? `unconnected databases: ${unconnected.join(', ')}`
                        : undefined),
            },
        };
    }

    /**
     * /healthz readiness 엔드포인트 등록 (P0-1).
     * 요청마다 DB 에 `SELECT 1` 을 보내 확인한다(3초 한도, 결과는 5초 재사용).
     * 완전 정상일 때만 200, degraded 면 503 을 반환하여
     * 오케스트레이터(k8s/LB/서버리스 워머)가 트래픽을 게이팅할 수 있게 한다.
     * 글로벌 라우트 미들웨어(DB 의존)보다 먼저, 직접 app 에 등록한다.
     */
    private setupHealthCheck(): void {
        this._app.get('/healthz', async (_req, res) => {
            await prismaManager.getCachedHealth();
            const readiness = this.getReadiness();
            // 운영에서는 상태 둘만 — `prisma` 칸은 ORM 이름 · DB 폴더 이름 · 부팅 오류 원문(호스트 ·
            // 포트 · 환경변수 이름)을 싣는다. 원인은 `initializePrismaManager` 의 로그와
            // `getReadiness()`(모니터 · getHealthStatus)에 남는다. 프록시/CDN 이 상태를 캐시하지 않게 no-store.
            res.set('Cache-Control', 'no-store');
            res.status(readiness.ready ? 200 : 503).json({
                status: readiness.ready ? 'ok' : 'degraded',
                ready: readiness.ready,
                // 실패 시 닫힘 — NODE_ENV 가 정확히 'development' 일 때만 상세를 싣는다(에러 본문과 같은 규칙).
                ...(ErrorHandler.isSanitizing() ? {} : { prisma: readiness.prisma }),
            });
        });
    }

    /**
     * 프레임워크 필수 미들웨어를 라우트보다 먼저 등록한다(Core 소유).
     * req.kusto 주입 → clientIp 해석 순서. 이후 app 의 글로벌 미들웨어/라우트가 이를 사용한다.
     */
    private setupCoreMiddleware(): void {
        this._app.use(kustoInitMiddleware);
        this._app.use(clientIpMiddleware);
    }

    /** dev 모니터 등록(메트릭 수집 미들웨어 + /__kusto/metrics). dev·localhost 전용. */
    private setupMonitor(): void {
        registerMonitor(this._app, {
            host: this._config.host || '0.0.0.0',
            port: this._config.port || 3000,
            getReadiness: () => {
                const r = this.getReadiness();
                const degraded =
                    r.prisma.error ||
                    (r.prisma.unconnected.length
                        ? `unconnected: ${r.prisma.unconnected.join(', ')}`
                        : undefined);
                return { ready: r.ready, degraded };
            },
            getRouteCount: () => this.countRoutes(),
        });
    }

    /** 등록된 라우트 수. 로더가 폴더마다 라우터를 중첩해 마운트하므로 하위 스택까지 센다. */
    private countRoutes(): number {
        return countRoutesInStack((this._app as unknown as { router?: RouterLike }).router?.stack);
    }
}

/** router v2 의 필요한 부분만: 라우트 레이어는 `route`, 중첩 라우터 레이어는 `handle.stack` 을 갖는다. */
interface RouterLike {
    stack?: Array<{ route?: unknown; handle?: RouterLike }>;
}

function countRoutesInStack(stack: RouterLike['stack']): number {
    if (!Array.isArray(stack)) return 0;
    return stack.reduce(
        (count, layer) => count + (layer.route ? 1 : countRoutesInStack(layer.handle?.stack)),
        0,
    );
}

// ── 종료 드레인의 유예 ───────────────────────────────────────────

/** 종료할 때 DB 연결이 닫히기를 기다리는 상한. */
const STOP_LIMIT_MS = 3_000;

/** `SHUTDOWN_DRAIN_MS` 가 없거나 읽을 수 없을 때의 유예. */
const DEFAULT_SHUTDOWN_DRAIN_MS = 25_000;
/** 유예가 지나 연결을 끊은 뒤, 끊긴 응답의 `close` 를 기다리는 상한(`Core.drain()`). */
const FORCED_CLOSE_SETTLE_MS = 1_000;

/**
 * 종료 드레인의 유예(ms)를 `process.env.SHUTDOWN_DRAIN_MS` 에서 해석한다.
 *
 * 0 이상의 정수가 아니면 기본값(25초)이다 — 오타가 유예를 0 으로 만들어 진행 중 응답을 바로
 * 끊는 것보다, 기본값만큼 기다리는 쪽이 덜 나쁘다. 0 은 유효하다(기다리지 않고 바로 끊는다).
 *
 * 정책 값이 아니라 환경값이다: 상한을 정하는 것은 우리 판단이 아니라 플랫폼이 SIGTERM 뒤
 * SIGKILL 을 보내기까지의 창이라는 **배포 환경의 사실**이고, 그 창보다 길게 잡으면 SIGKILL 이
 * 먼저 와서 드레인 뒤의 일까지 통째로 잃는다. `KEEP_ALIVE_TIMEOUT_MS` 와 같은 부류다.
 *
 * 기본값 25초는 **그 창을 아무도 알려 주지 않은 실행**의 값이다. 창을 아는 배포 환경(엔트리포인트
 * 스크립트 등)은 그 창에서 유도한 값을 `SHUTDOWN_DRAIN_MS` 로 넣어 이 기본값을 대체한다.
 */
export function resolveShutdownDrainMs(): number {
    const raw = process.env.SHUTDOWN_DRAIN_MS;
    if (raw === undefined || raw.trim() === '') return DEFAULT_SHUTDOWN_DRAIN_MS;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : DEFAULT_SHUTDOWN_DRAIN_MS;
}

// ── 서버 수명 타임아웃 ───────────────────────────────────────────

/** `KEEP_ALIVE_TIMEOUT_MS` 가 없거나 읽을 수 없을 때 — 흔한 프록시 idle(60초)보다 길게. */
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
/** `HEADERS_TIMEOUT_MS` 미지정 시 keepAlive 위로 두는 여유. */
const HEADERS_TIMEOUT_MARGIN_MS = 5_000;

/** 0 이상의 정수 문자열만 받는다. 없음/빈 문자열/그 밖은 `undefined`(호출자가 기본값을 쓴다). */
function parseNonNegativeIntEnv(raw: string | undefined): number | undefined {
    if (raw === undefined || raw.trim() === '') return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/**
 * `server.keepAliveTimeout` / `server.headersTimeout` 를 `KEEP_ALIVE_TIMEOUT_MS` /
 * `HEADERS_TIMEOUT_MS` 에서 해석한다(`resolveShutdownDrainMs` 와 같은 규칙).
 *
 * 0 이상의 정수가 아니면 기본값이다 — `''` 이 `Number('')` = 0 으로, 오타가 `NaN` 으로 서버에
 * 들어가 keep-alive 경합을 되살리거나 타임아웃을 끄지 않도록. 기본값: keepAlive 65000,
 * headers = keepAlive + 5000(headers 는 keepAlive 보다 커야 재사용 소켓에서 헤더 수신 중에 끊기지 않는다).
 * keepAlive 0 은 "제한 없음" 이라 더할 값이 아니다 — headers 는 기본값 70000 을 쓴다.
 */
export function resolveServerTimeouts(): { keepAliveTimeout: number; headersTimeout: number } {
    const keepAliveTimeout =
        parseNonNegativeIntEnv(process.env.KEEP_ALIVE_TIMEOUT_MS) ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
    const headersTimeout =
        parseNonNegativeIntEnv(process.env.HEADERS_TIMEOUT_MS) ??
        (keepAliveTimeout || DEFAULT_KEEP_ALIVE_TIMEOUT_MS) + HEADERS_TIMEOUT_MARGIN_MS;
    return { keepAliveTimeout, headersTimeout };
}

// Export singleton instance
export default Core.getInstance();
