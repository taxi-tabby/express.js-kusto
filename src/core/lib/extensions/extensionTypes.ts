import type { Express, RequestHandler } from 'express';
import type { log } from '@ext/winston';
import type { RouterContext, RouterMethodImpl } from '@lib/http/routing/expressRouter';

// Re-export the router context types so extension authors import everything from one place.
export type { RouterContext, RouterMethodImpl };

/**
 * Minimal read-only view of the boot configuration an extension may read.
 * Declared here (rather than importing CoreConfig from the bootstrap tier) so the
 * extensions tier keeps a one-way dependency direction. CoreConfig satisfies it structurally.
 */
export interface ExtensionRuntimeConfig {
    readonly basePath?: string;
    readonly routesPath?: string;
    readonly viewsPath?: string;
    readonly viewEngine?: string;
    readonly port?: number;
    readonly host?: string;
    readonly trustProxy?: boolean;
}

/**
 * Context passed to {@link KustoExtension.onInit}. Runs during Core init, after Express
 * setup and before routes load, so an extension can register middleware, static asset
 * routes, or services that routes then rely on.
 */
export interface ExtensionInitContext {
    /** The Express application; register middleware / static routes / services here. */
    app: Express;
    /** Read-only boot configuration. */
    config: ExtensionRuntimeConfig;
    /** Convenience wrapper over `app.use(mw)`. */
    registerMiddleware(mw: RequestHandler): void;
    /** Framework logger. */
    log: typeof log;
}

/** Context passed to {@link KustoExtension.onShutdown}. */
export interface ExtensionShutdownContext {
    /**
     * How long running work may take, in ms: the same grace the HTTP server gives its requests.
     * A hook that is still running a few seconds after it is left behind.
     */
    graceMs: number;
    /**
     * Resolves when no request is running any more. Wait for it before you close something that
     * requests use, such as a connection. `false` if the grace expired and requests were cut.
     */
    drained: Promise<boolean>;
    /** Framework logger. */
    log: typeof log;
}

/**
 * Context passed to {@link KustoExtension.onBuild}. Runs from the `kusto` CLI
 * generate/build path so an extension can participate in the build (e.g. bundle assets).
 */
export interface ExtensionBuildContext {
    /** Repository root (`process.cwd()`). */
    rootDir: string;
    /** Application workspace dir (`src/app`). */
    appDir: string;
    /** Whether this is a production build. */
    isProduction: boolean;
    /** Framework logger. */
    log: typeof log;
}

/**
 * A Kusto framework extension. Shipped by a separate npm package and activated by a thin
 * file under `src/app/extensions/` that default-exports it. All hooks are optional.
 */
export interface KustoExtension {
    /** Unique identifier, e.g. '@expressjs-kusto/react'. */
    name: string;
    /** Optional version string (informational). */
    version?: string;
    /** New ExpressRouter methods to register (method name -> implementation). */
    routerMethods?: Record<string, RouterMethodImpl>;
    /** Lifecycle hook run during Core init (after Express setup, before routes). */
    onInit?(ctx: ExtensionInitContext): void | Promise<void>;
    /**
     * Finish the work that is running, called once by `Application.shutdown()`. All extensions and the
     * HTTP server finish at the same time, and the databases stay connected until all are done. The server
     * takes no new connections when this runs, but requests may still be running and use this extension.
     * Never end the process here: other extensions may not be done.
     */
    onShutdown?(ctx: ExtensionShutdownContext): void | Promise<void>;
    /** Build hook run from the `kusto` CLI (e.g. bundle client assets). */
    onBuild?(ctx: ExtensionBuildContext): void | Promise<void>;
}

/** Identity helper for authoring extensions with full type-checking and inference. */
export function defineExtension(extension: KustoExtension): KustoExtension {
    return extension;
}

/** Runtime shape validation; the loader uses it to reject malformed default exports. */
export function isKustoExtension(value: unknown): value is KustoExtension {
    if (!value || typeof value !== 'object') return false;
    const e = value as Record<string, unknown>;
    if (typeof e.name !== 'string' || e.name.length === 0) return false;
    if (e.routerMethods !== undefined) {
        if (typeof e.routerMethods !== 'object' || e.routerMethods === null) return false;
        if (Object.values(e.routerMethods).some((v) => typeof v !== 'function')) return false;
    }
    if (e.onInit !== undefined && typeof e.onInit !== 'function') return false;
    if (e.onShutdown !== undefined && typeof e.onShutdown !== 'function') return false;
    if (e.onBuild !== undefined && typeof e.onBuild !== 'function') return false;
    return true;
}
