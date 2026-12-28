import { Express } from 'express';
import { Server } from 'http';
import { Core, CoreConfig } from '@core/bootstrap/Core';
import { log } from '@ext/winston';

/**
 * Application class - Simple and intuitive interface for the core functionality
 *
 * @example
 * ```typescript
 * import { Application } from '@core/core';
 *
 * const app = new Application({
 *   port: 3000,
 *   routesPath: './app/routes'
 * });
 *
 * app.start();
 * ```
 */
export class Application {
    private core: Core;
    private config: Partial<CoreConfig>;

    constructor(config?: Partial<CoreConfig>) {
        this.core = Core.getInstance();
        this.config = config || {};
    }

    /**
     * Initialize and start the application
     */
    public async start(): Promise<Server> {
        try {
            log.Info('Starting application...');
            const { shutdownCount } = this.core;

            // Initialize core with configuration (now async)
            await this.core.initialize(this.config);

            // Start server
            const server = await this.core.start(this.config.port, this.config.host, shutdownCount);

            return server;
        } catch (error) {
            log.Error('Failed to start application', { error });
            throw error;
        }
    }

    /**
     * Stop the application gracefully
     */
    public async stop(): Promise<void> {
        log.Info('Stopping application...');
        await this.core.stop();
        log.Info('Application stopped successfully');
        await log.drain(); // 외부로 보낼 로그. stop() 뒤에는 대개 process.exit() 가 온다
    }

    /**
     * 종료 드레인 — 새 연결을 받지 않고 진행 중 응답을 `graceMs` 까지 기다린다(`Core.drain()`,
     * 기본은 `SHUTDOWN_DRAIN_MS` · 25초). 다 끝나면 `true`, 남은 연결을 끊었으면 `false`.
     * `stop()` 과 달리 DB 연결을 건드리지 않는다 — 드레인 뒤의 마무리가 DB 를 쓸 수 있다.
     */
    public drain(graceMs?: number): Promise<boolean> {
        return this.core.drain(graceMs);
    }

    /**
     * 프로세스를 끝내기 전에 부른다: 진행 중인 요청과 확장의 일을 `graceMs`(기본 `SHUTDOWN_DRAIN_MS`,
     * 25초)까지 기다리고, DB 를 끊고, 남은 로그를 보낸다. `process.exit()` 는 부르는 쪽이 한다.
     */
    public async shutdown(graceMs?: number): Promise<void> {
        log.Info('Shutting down application...');
        await this.core.shutdown(graceMs);
        log.Info('Application shut down');
        await log.drain();
    }

    /**
     * Restart the application
     */
    public async restart(): Promise<Server> {
        log.Info('Restarting application...');
        await this.stop();
        return this.start();
    }

    /**
     * Get the Express app instance
     */
    public get express(): Express {
        return this.core.app;
    }

    /**
     * Get the HTTP server instance
     */
    public get server(): Server | undefined {
        return this.core.server;
    }

    /**
     * Get current configuration
     */
    public get configuration(): Required<CoreConfig> {
        return this.core.config;
    }

    /**
     * Check if application is running
     */
    public get isRunning(): boolean {
        return this.core.isRunning;
    }

    /**
     * Add custom middleware to the Express app
     */
    public use(...handlers: any[]): this {
        this.core.app.use(...handlers);
        return this;
    }

    /**
     * Get application health status
     *
     * P0-1: 단순히 서버 listen 여부만 보지 않고, Core 의 readiness(DB 연결 상태)를
     * 반영하여 degraded 를 정직하게 노출한다.
     */
    public getHealthStatus() {
        let status: 'healthy' | 'degraded' | 'stopped';
        let readiness: ReturnType<Core['getReadiness']> | undefined;

        if (!this.isRunning) {
            status = 'stopped';
        } else {
            readiness = this.core.getReadiness();
            status = readiness.ready ? 'healthy' : 'degraded';
        }

        return {
            status,
            readiness,
            uptime: process.uptime(),
            memory: process.memoryUsage(),
            version: process.version,
            config: this.configuration,
        };
    }
}

/**
 * Quick start function for simple use cases
 */
export function createApplication(config?: Partial<CoreConfig>): Application {
    return new Application(config);
}
