// filepath: r:\project\express.js-kusto\src\core\lib\prismaManager.ts

// Note: PrismaClient is dynamically imported from each database's client folder
// import { PrismaClient } from '@prisma/client'; // Removed - using dynamic imports instead
import * as fs from 'fs';
import * as path from 'path';
import { log } from '@ext/winston';
import {
    PrismaManagerWrapOverloads,
    PrismaManagerClientOverloads,
} from '@lib/types/generated-db-types';
import { loadEnvFiles } from '@lib/config/envFiles';
import { buildFieldTypeMapFromSchema, FieldTypeInfo } from '@lib/data/database/fieldTypeMap';
import { parsePrismaSchema } from '@lib/data/database/prismaSchemaParser';
import { resolveDatabaseUrl } from '@lib/data/database/databaseUrl';
import { createReconnectingClient } from '@lib/data/database/reconnectingClient';

/**
 * 폴더명을 환경변수명으로 변환.
 *
 * 변환 규칙:
 *   - camelCase 경계(소문자→대문자) 사이에 `_` 삽입 후 전체 대문자화
 *   - 끝에 `__KUSTO_RDB_URL` 접미사 부여
 *
 * 예:
 *   - `'default'` → `'DEFAULT__KUSTO_RDB_URL'`
 *   - `'myDatabase'` → `'MY_DATABASE__KUSTO_RDB_URL'`
 *   - `'user_account'` → `'USER_ACCOUNT__KUSTO_RDB_URL'`
 *
 * 실제 구현은 의존성 없는 단일 출처 모듈 `./dbNaming` 에 있고 여기서 re-export 한다.
 * (CLI 와의 중복 제거 — 기존 `@lib/prismaManager` import 호환을 위해 re-export 유지)
 */
export { folderNameToEnvVarName } from '@lib/data/database/dbNaming';
import { folderNameToEnvVarName } from '@lib/data/database/dbNaming';

/**
 * Database connection configuration interface
 */
export interface DatabaseConfig {
    name: string;
    schemaPath: string;
    isGenerated: boolean;
}

/**
 * List database folder names under `dbPath` (each `src/app/db/<name>/`).
 *
 * A missing directory is NOT an error — a service may legitimately use no database.
 * In that case this returns `[]`, so `PrismaManager.initialize()` boots without a DB
 * (and `/healthz` stays healthy) instead of failing. Single source of truth for
 * "which databases exist", used by the init scan.
 */
export function listDatabaseFolders(dbPath: string): string[] {
    if (!fs.existsSync(dbPath)) {
        return [];
    }
    return fs
        .readdirSync(dbPath, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name);
}

/**
 * True when running from a webpack bundle / dist artifact rather than the dev source tree.
 * The bundle's DefinePlugin injects WEBPACK_BUILD='true'; as a fallback, a production run with a
 * built `dist/server.js` present is also treated as bundled.
 */
function isBundledRuntime(cwd: string = process.cwd()): boolean {
    return (
        process.env.WEBPACK_BUILD === 'true' ||
        (process.env.NODE_ENV === 'production' &&
            fs.existsSync(path.join(cwd, 'dist', 'server.js')))
    );
}

/** Bundled location of app DB folders — the webpack build copies `src/app/db/**` here. */
function getDistDbBasePath(cwd: string = process.cwd()): string {
    return path.join(cwd, 'dist', 'src', 'app', 'db');
}

/**
 * Base directory holding app database folders (`<base>/<name>/`), dist-aware. The webpack build
 * copies `src/app/db/**` to `<dist>/src/app/db/**`. Inside the bundle that folder is found from the
 * bundle's own location (`__dirname`), not from the working directory: `node /app/dist/server.js` or
 * a Docker `WORKDIR /app/dist` must find the same databases. A production run of the source tree
 * with a built `dist/server.js` uses `<cwd>/dist`; otherwise `src/app/db`. SINGLE SOURCE for every
 * DB folder/schema/client path resolution in this module.
 */
export function getAppDbBasePath(
    cwd: string = process.cwd(),
    bundleDir: string = __dirname,
): string {
    if (process.env.WEBPACK_BUILD === 'true') return path.join(bundleDir, 'src', 'app', 'db');
    return isBundledRuntime(cwd) ? getDistDbBasePath(cwd) : path.join(cwd, 'src', 'app', 'db');
}

/** 연결 확인용 쿼리 하나를 기다리는 한도. */
const PING_TIMEOUT_MS = 3000;
/** 응답이 늦어 교체한 클라이언트를 닫기 전에 두는 시간. */
const RETIRE_DELAY_MS = 60000;
/** `getCachedHealth()` 결과를 다시 쓰는 시간 — 프로브가 몰려도 DB 에는 쿼리 하나만 간다. */
const HEALTH_CACHE_MS = 5000;

/**
 * `SELECT 1` 로 실제 연결을 확인한다. pg 어댑터의 `$connect()` 는 풀만 만들고 서버에 접속하지
 * 않으므로, 성공했다고 해서 DB 에 닿는다는 뜻이 아니다.
 */
class PingTimeoutError extends Error {}

async function pingClient(client: any): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            client.$queryRawUnsafe('SELECT 1'),
            new Promise((_, reject) => {
                timer = setTimeout(
                    () =>
                        reject(
                            new PingTimeoutError(
                                `Database ping timed out after ${PING_TIMEOUT_MS}ms`,
                            ),
                        ),
                    PING_TIMEOUT_MS,
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** 버리는 클라이언트를 닫는다. 응답 없는 서버를 기다리지 않도록 호출부는 await 하지 않는다. */
function discardClient(client: any, databaseName: string): void {
    void Promise.resolve(client.$disconnect()).catch((error: unknown) =>
        log.Debug(`Failed to close a discarded client: ${databaseName}`, { error }),
    );
}

const isModuleMissing = (error: any, packageName: string): boolean =>
    (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND') &&
    String(error?.message).includes(packageName);

export interface DatabaseHealth {
    overall: 'healthy' | 'degraded' | 'unhealthy';
    databases: Array<{
        name: string;
        status: 'healthy' | 'unhealthy' | 'not-connected';
        responseTime?: number;
        error?: string;
    }>;
}

/**
 * Prisma Manager Singleton Class
 * Manages multiple Prisma clients for different databases
 */
export class PrismaManager implements PrismaManagerWrapOverloads, PrismaManagerClientOverloads {
    private static instance: PrismaManager;
    private databases: Map<string, any> = new Map(); // Store actual client instances
    private configs: Map<string, DatabaseConfig> = new Map();
    private clientTypes: Map<string, any> = new Map(); // Store client type constructors
    private initialized: boolean = false;
    private reconnectionAttempts: Map<string, number> = new Map();
    private reconnectionCooldowns: Map<string, number> = new Map(); // 쿨다운 타임스탬프
    private reconnections: Map<string, Promise<boolean>> = new Map(); // 진행 중인 재연결 (DB 당 하나)
    private retiring: Map<any, NodeJS.Timeout> = new Map(); // 교체됐지만 아직 닫지 않은 클라이언트
    private unreachable: Set<string> = new Set(); // 마지막 확인에서 응답하지 않은 DB
    private cachedHealth: { expiresAt: number; result: Promise<DatabaseHealth> } | undefined;
    private readonly MAX_RECONNECTION_ATTEMPTS = 3;
    private readonly RECONNECTION_COOLDOWN_MS = 30000; // 30초 쿨다운

    /**
     * Private constructor to enforce singleton pattern
     */
    private constructor() {
        loadEnvFiles();
    }

    /**
     * Get the singleton instance of PrismaManager
     */
    public static getInstance(): PrismaManager {
        if (!PrismaManager.instance) {
            PrismaManager.instance = new PrismaManager();
        }
        return PrismaManager.instance;
    }

    /**
     * Initialize the Prisma Manager
     * Scans src/app/db folder for database configurations
     */
    public async initialize(): Promise<void> {
        if (this.initialized) {
            log.Debug('PrismaManager already initialized');
            return;
        }

        loadEnvFiles();
        this.cachedHealth = undefined;

        const dbPath = getAppDbBasePath();

        // DB 를 쓰지 않는 서비스는 src/app/db 가 아예 없을 수 있다 — 디렉터리 부재(또는 빈 폴더)는
        // 오류가 아니라 "DB 없음"으로 취급한다. 그래야 DB-less 앱이 degraded 가 아니라 healthy 로
        // 부팅한다(getReadiness 의 total=0 → healthy 와 일치).
        const folders = listDatabaseFolders(dbPath);

        if (folders.length === 0) {
            this.initialized = true;
            if (fs.existsSync(dbPath)) {
                log.Info('No databases configured; running without a database.');
            } else {
                log.Warn('Database folder not found; running without a database.', { dbPath });
            }
            return;
        }

        // 개발 환경에서만 상세 로그 출력
        if (process.env.NODE_ENV === 'development') {
            log.Debug(`Found ${folders.length} database folders:`, folders);
        }

        // Process each database folder with error handling
        for (const folderName of folders) {
            try {
                await this.processDatabaseFolder(folderName, dbPath);
            } catch (error) {
                log.Error(`Failed to process database folder '${folderName}'`, { error });
                // Continue with other databases instead of failing completely
            }
        }

        this.initialized = true;

        // 간소화된 초기화 로그
        const connectedCount = this.getStatus().connectedDatabases;
        const totalCount = folders.length;

        if (connectedCount === 0) {
            log.Warn('No databases connected');
        } else {
            log.Info(`PrismaManager: ${connectedCount}/${totalCount} databases ready`);
        }
    }

    /**
     * Process a single database folder
     */
    private async processDatabaseFolder(folderName: string, dbPath: string): Promise<void> {
        const folderPath = path.join(dbPath, folderName);
        const schemaPath = path.join(folderPath, 'schema.prisma');

        // Check if schema.prisma exists
        if (!fs.existsSync(schemaPath)) {
            log.Warn(`No schema.prisma found in ${folderName}, skipping...`);
            return;
        }

        // Check if Prisma client is generated
        const isGenerated = await this.checkIfGenerated(folderName);

        if (!isGenerated) {
            log.Warn(`Prisma client not generated for ${folderName}, skipping connection...`);
            this.configs.set(folderName, {
                name: folderName,
                schemaPath,
                isGenerated: false,
            });
            return;
        }

        try {
            // Dynamically import the generated Prisma client
            let clientModule;
            let DatabasePrismaClient;

            // Webpack/Production 환경 감지: dist/server.js 존재만으로 판단하지 않음
            // NODE_ENV가 development면 무조건 개발 경로 사용
            const isWebpackBuild = isBundledRuntime();

            if (isWebpackBuild) {
                // In webpack build/production environment
                const clientIndexPath = path.join(folderPath, 'client', 'index.js');

                // Check if built client exists
                if (!fs.existsSync(clientIndexPath)) {
                    throw new Error(`Built Prisma client not found at: ${clientIndexPath}`);
                }

                try {
                    // Multiple fallback strategies for loading the module
                    let nodeRequire: any;

                    // Strategy 1: Try Module.createRequire
                    try {
                        const Module = eval('require')('module');
                        nodeRequire = Module.createRequire(__filename);
                    } catch (_e) {
                        // Strategy 2: Direct eval require
                        nodeRequire = eval('require');
                    }

                    // Clear cache and load the module
                    delete nodeRequire.cache[clientIndexPath];
                    clientModule = nodeRequire(clientIndexPath);
                    DatabasePrismaClient = clientModule.PrismaClient;

                    if (!DatabasePrismaClient) {
                        throw new Error(`PrismaClient not found in module: ${clientIndexPath}`);
                    }

                    log.Debug(`Successfully loaded Prisma client for ${folderName} from dist path`);
                } catch (error) {
                    throw new Error(
                        `Failed to load Prisma client for ${folderName} from ${clientIndexPath}: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            } else {
                // Development environment - enhanced client loading with cache clearing
                const clientPath = path.join(folderPath, 'client');
                log.Debug(
                    `Loading Prisma client for ${folderName} from development path: ${clientPath}`,
                );

                try {
                    // 개발 모드에서 모듈 캐시 완전 클리어
                    if (process.env.NODE_ENV === 'development') {
                        // Clear require cache for this client module (cross-platform path handling)
                        const normalizedClientPath = clientPath.replace(/\\/g, '/');
                        Object.keys(require.cache).forEach((key) => {
                            const normalizedKey = key.replace(/\\/g, '/');
                            if (
                                normalizedKey.includes(normalizedClientPath) ||
                                normalizedKey.includes(`/db/${folderName}/client`) ||
                                normalizedKey.includes(`\\db\\${folderName}\\client`)
                            ) {
                                delete require.cache[key];
                                log.Silly(`Cleared cache for: ${key}`);
                            }
                        });
                    }

                    // Check if client files exist before importing
                    const clientIndexPath = path.join(clientPath, 'index.js');
                    const clientIndexTsPath = path.join(clientPath, 'index.d.ts');

                    if (!fs.existsSync(clientIndexPath)) {
                        throw new Error(
                            `Prisma client index.js not found at: ${clientIndexPath}. Please run 'npx prisma generate --schema=${path.join(folderPath, 'schema.prisma')}'`,
                        );
                    }

                    if (!fs.existsSync(clientIndexTsPath)) {
                        log.Warn(
                            `Prisma client TypeScript definitions not found at: ${clientIndexTsPath}`,
                        );
                    }

                    // Dynamic import with timestamp to avoid ES module cache
                    const timestamp = Date.now();
                    let importPath = clientPath;

                    // Try import with cache busting
                    try {
                        // First try with timestamp query (works in some environments)
                        importPath = `${clientPath}?t=${timestamp}`;
                        clientModule = await import(importPath);
                    } catch (_timestampError) {
                        // Fallback to normal import
                        log.Debug(`Timestamp import failed, using normal import for ${folderName}`);
                        importPath = clientPath;
                        clientModule = await import(importPath);
                    }

                    DatabasePrismaClient = clientModule.PrismaClient;

                    if (!DatabasePrismaClient) {
                        throw new Error(
                            `PrismaClient not found in module: ${importPath}. Module exports: ${Object.keys(clientModule || {}).join(', ')}`,
                        );
                    }

                    // Verify the client has expected properties
                    if (typeof DatabasePrismaClient !== 'function') {
                        throw new Error(
                            `PrismaClient is not a constructor function. Type: ${typeof DatabasePrismaClient}`,
                        );
                    }

                    log.Debug(
                        `Successfully loaded Prisma client for ${folderName} from development path`,
                    );
                } catch (importError: any) {
                    log.Error(`Failed to load Prisma client for ${folderName}`, {
                        clientPath,
                        error: importError,
                    });

                    // Try fallback to dist path if exists (development with build)
                    const distClientPath = path.join(getDistDbBasePath(), folderName, 'client');
                    const distClientIndexPath = path.join(distClientPath, 'index.js');

                    if (fs.existsSync(distClientIndexPath)) {
                        log.Debug(`Attempting fallback to dist client for ${folderName}...`);
                        try {
                            let nodeRequire: any;
                            try {
                                const Module = eval('require')('module');
                                nodeRequire = Module.createRequire(__filename);
                            } catch (_e) {
                                nodeRequire = eval('require');
                            }

                            delete nodeRequire.cache[distClientIndexPath];
                            clientModule = nodeRequire(distClientIndexPath);
                            DatabasePrismaClient = clientModule.PrismaClient;

                            if (!DatabasePrismaClient) {
                                throw new Error(
                                    `PrismaClient not found in dist module: ${distClientIndexPath}`,
                                );
                            }

                            log.Debug(`Fallback to dist client successful for ${folderName}`);
                        } catch (distError) {
                            throw new Error(
                                `Both development and dist client loading failed for ${folderName}. Development error: ${importError.message}, Dist error: ${distError}`,
                            );
                        }
                    } else {
                        throw new Error(
                            `Development client loading failed for ${folderName}: ${importError.message}. Dist fallback not available.`,
                        );
                    }
                }
            }

            // Store the client type constructor for type information
            this.clientTypes.set(folderName, DatabasePrismaClient);

            const connectionUrl = this.getDatabaseUrl(folderName);

            // Create Prisma client instance with provider-specific driver adapter
            const clientOptions = await this.buildClientOptions(folderName, connectionUrl);
            const prismaClient = new DatabasePrismaClient(clientOptions);

            // 서버가 지금 응답하지 않아도 클라이언트는 등록한다. CRUD() 가 라우트 등록 시점에
            // getWrap() 을 부르고, DB 가 돌아오면 같은 클라이언트가 다시 접속한다.
            this.databases.set(folderName, prismaClient);
            this.configs.set(folderName, {
                name: folderName,
                schemaPath,
                isGenerated: true,
            });
            this.reconnectionAttempts.set(folderName, 0);
            this.reconnectionCooldowns.delete(folderName);

            await this.connectOnBoot(prismaClient, folderName);

            // Dynamically extend the DatabaseClientMap interface with the actual client type
            this.extendDatabaseClientMap(folderName, DatabasePrismaClient);

            // Dynamically create getter methods for this database
            this.createDynamicMethods(folderName);
        } catch (error) {
            // Store failed config for reference
            this.configs.set(folderName, {
                name: folderName,
                schemaPath,
                isGenerated: true, // We know it's generated, just the setup failed
            });
            throw error;
        }
    }

    /**
     * Check if Prisma client is generated for a database
     */
    private async checkIfGenerated(folderName: string): Promise<boolean> {
        try {
            // Check if the specific database schema exists
            const schemaPath = path.join(getAppDbBasePath(), folderName, 'schema.prisma');
            if (!fs.existsSync(schemaPath)) {
                return false;
            }

            // Read schema file to check if it has valid content
            const schemaContent = fs.readFileSync(schemaPath, 'utf-8');

            // Check for generator block (any name, not just "client")
            const hasGenerator =
                /generator\s+\w+\s*{[\s\S]*?provider\s*=\s*["']prisma-client-js["'][\s\S]*?}/m.test(
                    schemaContent,
                );

            // Check for datasource block (any name, not just "db")
            // Prisma 7: url is optional in schema (moved to prisma.config.ts)
            const hasDatasource = /datasource\s+\w+\s*{[\s\S]*?provider\s*=/m.test(schemaContent);

            if (!hasGenerator || !hasDatasource) {
                return false;
            }

            // Check if the generated client directory exists and has the expected files
            const clientPath = path.join(getAppDbBasePath(), folderName, 'client');
            if (!fs.existsSync(clientPath)) {
                return false;
            }

            // Check if essential client files exist
            const indexJsPath = path.join(clientPath, 'index.js');
            const packageJsonPath = path.join(clientPath, 'package.json');

            return fs.existsSync(indexJsPath) && fs.existsSync(packageJsonPath);
        } catch (_error) {
            return false;
        }
    }

    private readSchema(folderName: string): string {
        return fs.readFileSync(path.join(getAppDbBasePath(), folderName, 'schema.prisma'), 'utf-8');
    }

    /**
     * Create a driver adapter based on the schema provider.
     * Prisma 7 needs a driver adapter for every provider; the package is imported only when used.
     */
    private async createDriverAdapter(folderName: string, connectionUrl: string): Promise<any> {
        const provider = parsePrismaSchema(this.readSchema(folderName)).datasource?.provider;
        let packageName = '';
        try {
            switch (provider) {
                case 'postgresql':
                case 'postgres': {
                    packageName = '@prisma/adapter-pg';
                    const { PrismaPg } = await import('@prisma/adapter-pg');
                    return new PrismaPg({ connectionString: connectionUrl });
                }
                case 'mysql': {
                    packageName = '@prisma/adapter-mariadb';
                    const { PrismaMariaDb } = await import('@prisma/adapter-mariadb' as string);
                    return new PrismaMariaDb(connectionUrl);
                }
                case 'sqlite': {
                    packageName = '@prisma/adapter-better-sqlite3';
                    const { PrismaBetterSqlite3 } = await import('@prisma/adapter-better-sqlite3');
                    return new PrismaBetterSqlite3({ url: connectionUrl });
                }
            }
        } catch (error) {
            if (!isModuleMissing(error, packageName)) throw error;
            throw new Error(
                `Database '${folderName}' (${provider}) needs the '${packageName}' package. Run: npm install ${packageName}`,
            );
        }
        throw new Error(
            `Database '${folderName}' has unsupported datasource provider '${provider ?? 'none'}'. Supported: postgresql, mysql, sqlite`,
        );
    }

    /** 스키마와 환경변수에서 접속 주소를 정한다. 규칙은 {@link resolveDatabaseUrl} 하나에 있다. */
    private getDatabaseUrl(folderName: string): string {
        const { envVarName, origin, url } = resolveDatabaseUrl(
            this.readSchema(folderName),
            folderName,
        );
        if (!url) {
            throw new Error(
                `Environment variable ${envVarName} not found for database ${folderName}`,
            );
        }
        if (origin === 'commented-url') {
            log.Warn(
                `Database '${folderName}' uses ${envVarName} from a commented-out url line in schema.prisma; this fallback will be removed`,
                { useInstead: folderNameToEnvVarName(folderName) },
            );
        }
        return url;
    }

    /**
     * Get database provider information for all connected databases
     */
    public getDatabaseProviders(): Array<{
        database: string;
        provider: string;
        connected: boolean;
    }> {
        return this.getAllConfigs().map(({ name }) => ({
            database: name,
            provider: this.getProviderForDatabase(name),
            connected: this.isReachable(name),
        }));
    }

    /**
     * Get database provider for a specific database
     */
    // provider 는 프로세스 수명 동안 불변(schema.prisma 의 datasource provider) → 1회 읽고 캐시.
    // 모니터가 폴링마다 호출하므로 동기 fs.readFileSync 를 매번 하지 않도록 한다.
    private providerCache: Map<string, string> = new Map();

    public getProviderForDatabase(databaseName: string): string {
        const cached = this.providerCache.get(databaseName);
        if (cached !== undefined) return cached;

        const config = this.getDatabaseConfig(databaseName);
        if (!config) {
            throw new Error(`Database ${databaseName} not found`);
        }

        try {
            const provider =
                parsePrismaSchema(this.readSchema(databaseName)).datasource?.provider ?? 'unknown';
            this.providerCache.set(databaseName, provider);
            return provider;
        } catch (error) {
            log.Error(`Failed to get provider for ${databaseName}`, { error });
            return 'unknown';
        }
    }

    // 모델 필드 타입 맵 캐시 (db.model -> Map<fieldName, FieldTypeInfo>).
    // Prisma 런타임 데이터모델은 프로세스 수명 동안 불변이므로 1회 읽고 캐시한다.
    private fieldTypeMapCache: Map<string, Map<string, FieldTypeInfo> | null> = new Map();

    /**
     * Get a model's field-type map by parsing the database's schema.prisma.
     *
     * CRUD 배열 연산자(all/elemMatch/size)가 scalar list / Json 필드에만 적용되도록
     * 검증하는 데 쓰인다. Prisma 7 런타임 데이터모델은 필드에 isList 를 담지 않으므로
     * (scalar list 와 일반 scalar 구분 불가), getProviderForDatabase 와 동일하게
     * schema.prisma 파일을 읽어 순수 파서 {@link buildFieldTypeMapFromSchema}
     * (data 티어, devtools 비의존)로 파싱한다 — one-way 티어 규칙 준수.
     * 스키마 파일/모델 해석 실패 시 null 을 반환한다 — 호출부는 이 경우 배열 연산자를
     * 400 으로 거부해 존재하지 않는 Prisma 키를 방출하지 않는다.
     */
    public getFieldTypeMap(
        databaseName: string,
        modelName: string,
    ): Map<string, FieldTypeInfo> | null {
        const cacheKey = `${databaseName}.${modelName}`;
        if (this.fieldTypeMapCache.has(cacheKey)) {
            return this.fieldTypeMapCache.get(cacheKey)!;
        }

        let result: Map<string, FieldTypeInfo> | null = null;
        try {
            result = buildFieldTypeMapFromSchema(this.readSchema(databaseName), modelName);
        } catch (error) {
            log.Debug(`getFieldTypeMap failed for ${cacheKey}: ${(error as Error).message}`);
            result = null;
        }

        this.fieldTypeMapCache.set(cacheKey, result);
        return result;
    }

    /**
     * 끊긴 DB 에 다시 붙는다. 동시에 여러 요청이 불러도 재연결은 DB 당 하나만 돌고 결과를 나눠 갖는다.
     * @returns 지금 쓸 수 있는 클라이언트가 있으면 true
     */
    public reconnectDatabase(databaseName: string): Promise<boolean> {
        const running = this.reconnections.get(databaseName);
        if (running) return running;

        const reconnection = this.reconnect(databaseName).finally(() =>
            this.reconnections.delete(databaseName),
        );
        this.reconnections.set(databaseName, reconnection);
        return reconnection;
    }

    private async reconnect(databaseName: string): Promise<boolean> {
        const now = Date.now();
        const cooldownUntil = this.reconnectionCooldowns.get(databaseName) || 0;
        if (now < cooldownUntil) {
            const remainingSec = Math.ceil((cooldownUntil - now) / 1000);
            log.Debug(
                `Database '${databaseName}' reconnection in cooldown (${remainingSec}s remaining)`,
            );
            return false;
        }

        try {
            await this.pingOrReplaceClient(databaseName);
        } catch (error) {
            const attempts = (this.reconnectionAttempts.get(databaseName) || 0) + 1;
            const limitReached = attempts >= this.MAX_RECONNECTION_ATTEMPTS;
            this.unreachable.add(databaseName);
            this.reconnectionAttempts.set(databaseName, limitReached ? 0 : attempts);
            if (limitReached) {
                this.reconnectionCooldowns.set(
                    databaseName,
                    Date.now() + this.RECONNECTION_COOLDOWN_MS,
                );
            }
            log.Error(`Failed to reconnect to database '${databaseName}'`, {
                attempt: attempts,
                maxAttempts: this.MAX_RECONNECTION_ATTEMPTS,
                ...(limitReached ? { cooldownMs: this.RECONNECTION_COOLDOWN_MS } : {}),
                error,
            });
            return false;
        }

        this.unreachable.delete(databaseName);
        this.reconnectionAttempts.set(databaseName, 0);
        this.reconnectionCooldowns.delete(databaseName);
        return true;
    }

    /**
     * 기존 클라이언트가 응답하면 그대로 쓴다(풀은 끊긴 연결을 스스로 바꾼다). 아니면 새
     * 클라이언트가 응답하는 것을 확인한 뒤에만 바꾼다 — 기존 것은 그때까지 등록된 채로 남는다.
     */
    private async pingOrReplaceClient(databaseName: string): Promise<void> {
        const existing = this.databases.get(databaseName);
        let timedOut = false;
        if (existing) {
            try {
                await pingClient(existing);
                return;
            } catch (error) {
                timedOut = error instanceof PingTimeoutError;
                log.Debug(`Existing client did not answer: ${databaseName}`, { error });
            }
        }

        const DatabasePrismaClient = this.clientTypes.get(databaseName);
        if (!DatabasePrismaClient) {
            throw new Error(`Cannot recreate client for '${databaseName}': client type not found`);
        }
        const replacement = new DatabasePrismaClient(
            await this.buildClientOptions(databaseName, this.getDatabaseUrl(databaseName)),
        );
        try {
            await replacement.$connect();
            await pingClient(replacement);
        } catch (error) {
            discardClient(replacement, databaseName);
            throw error;
        }
        // 재연결하는 동안 서버가 멈췄으면(disconnectAll) 새 클라이언트를 등록하지 않는다.
        if (!this.initialized) {
            discardClient(replacement, databaseName);
            throw new Error('PrismaManager was disconnected during the reconnection');
        }
        this.databases.set(databaseName, replacement);
        if (existing && timedOut) {
            this.retireClient(existing, databaseName);
        } else if (existing) {
            discardClient(existing, databaseName);
        }
        log.Info(`Reconnected to database '${databaseName}' with a new client`);
    }

    /**
     * 응답이 늦은 클라이언트는 죽은 것이 아니라 바쁜 것일 수 있다. 바로 닫으면 풀에서 연결을
     * 기다리던 쿼리가 영영 끝나지 않으므로, 그 쿼리들이 끝날 시간을 준 뒤 닫는다.
     */
    private retireClient(client: any, databaseName: string): void {
        const timer = setTimeout(() => {
            this.retiring.delete(client);
            discardClient(client, databaseName);
        }, RETIRE_DELAY_MS);
        timer.unref();
        this.retiring.set(client, timer);
    }

    /**
     * Build Prisma client constructor options for a database.
     *
     * Shared by both the initial connection path (`processDatabaseFolder`) and the
     * reconnection path (`pingOrReplaceClient`) so the option shape stays in one place.
     * Produces `{ log, errorFormat: 'minimal' }` plus the provider's driver adapter.
     */
    private async buildClientOptions(databaseName: string, connectionUrl: string): Promise<any> {
        const adapter = await this.createDriverAdapter(databaseName, connectionUrl);
        return {
            log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
            errorFormat: 'minimal',
            adapter,
        };
    }

    /**
     * 부팅 시 연결 확인: 1초 간격으로 최대 3회. 실패해도 던지지 않는다 — 서버는 뜨고
     * `/healthz` 가 503 으로 알리며, DB 가 돌아오면 저절로 회복한다.
     */
    private async connectOnBoot(client: any, databaseName: string): Promise<void> {
        const maxAttempts = 3;
        for (let attempt = 1; ; attempt++) {
            try {
                await client.$connect();
                await pingClient(client);
                this.unreachable.delete(databaseName);
                log.Debug(`Connected to database: ${databaseName}`);
                return;
            } catch (error) {
                if (attempt >= maxAttempts) {
                    this.unreachable.add(databaseName);
                    log.Error(`Database '${databaseName}' is not reachable`, {
                        attempts: maxAttempts,
                        error,
                    });
                    return;
                }
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }
    }

    /**
     * Get a Prisma client instance by database name with proper typing.
     *
     * NOTE: This is the raw client without the lazy reconnect proxy. Use `getWrap()`
     * if you need the auto-reconnect behavior used in serverless environments.
     */
    public async getClient<T = any>(databaseName: string): Promise<T> {
        try {
            // Get caller information for hint tracking
            const callerInfo = this.getCallerSourceInfo();

            if (!this.initialized) {
                log.Error('PrismaManager not initialized. Call initialize() first.');
                log.Error(
                    `Called from: ${callerInfo.filePath}${callerInfo.lineNumber ? `:${callerInfo.lineNumber}` : ''}`,
                );
                throw new Error(
                    '데이터베이스 관리자가 초기화되지 않았습니다. 애플리케이션 시작 시 initialize()를 호출했는지 확인하세요.',
                );
            }

            // Check if database exists in configs
            if (!this.configs.has(databaseName)) {
                const availableDbs = Array.from(this.configs.keys());
                const dbList = availableDbs.length > 0 ? availableDbs.join(', ') : '없음';
                log.Error(`Database '${databaseName}' not found. Available: ${dbList}`);
                log.Error(
                    `Called from: ${callerInfo.filePath}${callerInfo.lineNumber ? `:${callerInfo.lineNumber}` : ''}`,
                );
                throw new Error(
                    `데이터베이스 '${databaseName}'를 찾을 수 없습니다. 사용 가능한 데이터베이스: ${dbList}`,
                );
            }

            // 개발 모드에서 클라이언트 무결성 검증 및 필요시 새로고침
            if (process.env.NODE_ENV === 'development') {
                const isClientHealthy = await this.verifyAndRefreshClientIfNeeded(databaseName);
                if (!isClientHealthy) {
                    log.Warn(`Client verification failed for ${databaseName}, but continuing...`);
                }
            }

            const client = this.databases.get(databaseName);
            if (!client) {
                log.Error(`Database client '${databaseName}' not found`);
                log.Error(
                    `Called from: ${callerInfo.filePath}${callerInfo.lineNumber ? `:${callerInfo.lineNumber}` : ''}`,
                );
                throw new Error(`데이터베이스 '${databaseName}' 클라이언트를 찾을 수 없습니다.`);
            }

            // raw 클라이언트 반환 (재연결 없음, 성능 우선 경로)
            // 서버리스 환경에서 자동 재연결이 필요하면 getWrap() 사용
            return client as T;
        } catch (error) {
            if (error instanceof Error) {
                throw error; // 이미 처리된 오류는 그대로 전달
            }
            throw new Error(`데이터베이스 클라이언트 획득 중 오류가 발생했습니다: ${error}`);
        }
    }

    /**
     * Get a Prisma client instance synchronously (without reconnection logic)
     * Use this only when you're sure the connection is healthy
     * For most cases, use getClient() instead
     */
    public getClientSync<T = any>(databaseName: string): T {
        try {
            if (!this.initialized) {
                log.Error('PrismaManager not initialized. Call initialize() first.');
                throw new Error(
                    '데이터베이스 관리자가 초기화되지 않았습니다. 애플리케이션 시작 시 initialize()를 호출했는지 확인하세요.',
                );
            }

            const client = this.databases.get(databaseName);
            if (!client) {
                const availableDbs = Array.from(this.databases.keys());
                const dbList = availableDbs.length > 0 ? availableDbs.join(', ') : '없음';
                log.Error(`Database '${databaseName}' not found. Available: ${dbList}`);
                throw new Error(
                    `데이터베이스 '${databaseName}'를 찾을 수 없습니다. 사용 가능한 데이터베이스: ${dbList}`,
                );
            }

            // Return the client with its original type preserved from dynamic import
            return client as T;
        } catch (error) {
            if (error instanceof Error) {
                throw error; // 이미 처리된 오류는 그대로 전달
            }
            throw new Error(`데이터베이스 클라이언트 획득 중 오류가 발생했습니다: ${error}`);
        }
    }

    /**
     * Extract caller source information from stack trace for hint tracking
     * @returns Object containing file path and line number information
     */
    private getCallerSourceInfo(): { filePath: string; lineNumber?: number | undefined } {
        const stack = new Error().stack;
        let filePath = 'Unknown';
        let lineNumber: number | undefined;

        // Extract caller file path from stack trace
        if (stack) {
            const stackLines = stack.split('\n');
            // First line is current function, second line is the calling method, third line is the actual user code caller
            const callerLine = stackLines[3] || '';

            // Regular expression to handle both Windows paths (with drive letters) and general paths
            const fileMatch =
                callerLine.match(/\(([a-zA-Z]:\\[^:]+|\/?[^:]+):(\d+):(\d+)\)/) ||
                callerLine.match(/at\s+([a-zA-Z]:\\[^:]+|\/?[^:]+):(\d+):(\d+)/);

            // Both capture groups are always set on a match — the extra checks only narrow the type.
            if (fileMatch && fileMatch[1] !== undefined && fileMatch[2] !== undefined) {
                filePath = fileMatch[1];
                lineNumber = parseInt(fileMatch[2], 10);
            }
        }

        return { filePath, lineNumber };
    }

    /**
     * Get a wrapped client that reconnects and retries on connection errors.
     * 다시 보내도 안전한 요청만 재시도한다 — 규칙은 {@link createReconnectingClient} 에 있다.
     * Synchronous version for use in repositories
     */
    public getWrap(databaseName: string): any {
        try {
            if (!this.initialized) {
                throw new Error(
                    '데이터베이스 관리자가 초기화되지 않았습니다. 애플리케이션 시작 시 initialize()를 호출했는지 확인하세요.',
                );
            }

            const existingClient = this.databases.get(databaseName);
            if (!existingClient) {
                const availableDbs = Array.from(this.databases.keys());
                const dbList = availableDbs.length > 0 ? availableDbs.join(', ') : '없음';
                throw new Error(
                    `데이터베이스 '${databaseName}'를 찾을 수 없습니다. 사용 가능한 데이터베이스: ${dbList}`,
                );
            }

            return createReconnectingClient({
                current: () => {
                    const client = this.databases.get(databaseName);
                    if (!client) throw new Error(`Database '${databaseName}' is disconnected`);
                    return client;
                },
                reconnect: () => this.reconnectDatabase(databaseName),
            });
        } catch (error) {
            if (error instanceof Error) {
                throw error;
            }
            throw new Error(`데이터베이스 래핑된 클라이언트 획득 중 오류가 발생했습니다: ${error}`);
        }
    }

    /**
     * Get all available database names
     */
    public getAvailableDatabases(): string[] {
        return Array.from(this.databases.keys());
    }

    /**
     * Get database configuration
     */
    public getDatabaseConfig(databaseName: string): DatabaseConfig | undefined {
        return this.configs.get(databaseName);
    }

    /**
     * Get all database configurations
     */
    public getAllConfigs(): DatabaseConfig[] {
        return Array.from(this.configs.values());
    }

    /**
     * 클라이언트가 등록돼 있는지. 지금 DB 가 응답하는지는 {@link healthCheck} 로 확인한다.
     */
    public isConnected(databaseName: string): boolean {
        return this.databases.has(databaseName);
    }

    /** 등록돼 있고 마지막 확인에서 응답했는지. */
    private isReachable(databaseName: string): boolean {
        return this.databases.has(databaseName) && !this.unreachable.has(databaseName);
    }

    /** 해당 DB 의 현재 누적 재연결 시도 횟수(읽기 전용, 모니터링용). */
    public getReconnectionAttempts(databaseName: string): number {
        return this.reconnectionAttempts.get(databaseName) || 0;
    }

    /**
     * Disconnect all databases
     */
    public async disconnectAll(): Promise<void> {
        this.initialized = false;
        this.retiring.forEach((timer) => clearTimeout(timer));
        const clients = [...this.databases.values(), ...this.retiring.keys()];
        this.retiring.clear();
        const disconnectPromises = clients.map((client) =>
            client
                .$disconnect()
                .catch((error: any) => log.Error('Error disconnecting Prisma client', { error })),
        );

        await Promise.all(disconnectPromises);
        this.databases.clear();
        this.unreachable.clear();
        this.cachedHealth = undefined;
        log.Info('All Prisma clients disconnected');
    }

    /**
     * Get connection status. `connected` 는 마지막 연결 확인(부팅, 재연결, healthCheck) 결과다.
     */
    public getStatus(): {
        initialized: boolean;
        connectedDatabases: number;
        totalDatabases: number;
        databases: { name: string; connected: boolean; generated: boolean }[];
    } {
        return {
            initialized: this.initialized,
            connectedDatabases: Array.from(this.configs.keys()).filter((name) =>
                this.isReachable(name),
            ).length,
            totalDatabases: this.configs.size,
            databases: Array.from(this.configs.values()).map((config) => ({
                name: config.name,
                connected: this.isReachable(config.name),
                generated: config.isGenerated,
            })),
        };
    }
    /**
     * Execute a transaction across multiple databases
     * Note: This is for separate transactions, not distributed transactions
     */
    public async executeTransactions<T>(
        operations: Array<{
            database: string;
            operation: (client: any) => Promise<T>;
        }>,
    ): Promise<T[]> {
        const results: T[] = [];
        for (const { database, operation } of operations) {
            // getWrap을 사용하여 서버리스 재연결 지원
            const client = this.getWrap(database);
            const result = await client.$transaction(async (tx: any) => {
                return operation(tx);
            });
            results.push(result);
        }

        return results;
    }

    /**
     * Get raw database connection for custom queries
     * 서버리스 재연결을 지원하기 위해 getWrap을 사용합니다.
     */
    public async executeRawQuery<T = any>(
        database: string,
        query: string,
        params?: any[],
    ): Promise<T[]> {
        const client = this.getWrap(database);
        return client.$queryRawUnsafe(query, ...(params || []));
    }

    /**
     * 설정된 모든 DB 에 `SELECT 1` 을 보낸다. 클라이언트가 없는 DB 도 결과에 들어가고 전체 판정에
     * 반영된다. 설정된 DB 가 없으면 healthy 다.
     */
    public async healthCheck(): Promise<DatabaseHealth> {
        const databases = await Promise.all(
            this.getAllConfigs().map(
                async ({ name }): Promise<DatabaseHealth['databases'][number]> => {
                    const client = this.databases.get(name);
                    if (!client) return { name, status: 'not-connected' };

                    const start = Date.now();
                    try {
                        await pingClient(client);
                        this.unreachable.delete(name);
                        return { name, status: 'healthy', responseTime: Date.now() - start };
                    } catch (error) {
                        this.unreachable.add(name);
                        return {
                            name,
                            status: 'unhealthy',
                            error: error instanceof Error ? error.message : String(error),
                        };
                    }
                },
            ),
        );

        const healthyCount = databases.filter(({ status }) => status === 'healthy').length;
        const overall =
            healthyCount === databases.length
                ? 'healthy'
                : healthyCount > 0
                  ? 'degraded'
                  : 'unhealthy';
        return { overall, databases };
    }

    /** `/healthz` 용: 최근 결과를 잠깐 다시 쓰고, 동시에 온 요청은 확인 하나를 나눠 갖는다. */
    public getCachedHealth(): Promise<DatabaseHealth> {
        const now = Date.now();
        if (!this.cachedHealth || now >= this.cachedHealth.expiresAt) {
            this.cachedHealth = { expiresAt: now + HEALTH_CACHE_MS, result: this.healthCheck() };
        }
        return this.cachedHealth.result;
    }

    /**
     * Dynamically create typed getter methods for each database
     */
    private createDynamicMethods(databaseName: string): void {
        const methodName = `get${databaseName.charAt(0).toUpperCase() + databaseName.slice(1)}Client`;

        // Only create the method if it doesn't already exist
        if (!(this as any)[methodName]) {
            (this as any)[methodName] = () => {
                return this.getWrap(databaseName);
            };
        }
    }

    /**
     * Force refresh a specific database client
     * Useful when schema changes or client is out of sync
     */
    public async forceRefreshClient(databaseName: string): Promise<void> {
        log.Debug(`Force refreshing client for database: ${databaseName}`);

        // Disconnect existing client
        const existingClient = this.databases.get(databaseName);
        if (existingClient && typeof existingClient.$disconnect === 'function') {
            try {
                await existingClient.$disconnect();
            } catch (error) {
                log.Warn(`Error disconnecting existing client: ${error}`);
            }
        }

        // 클라이언트는 새 것으로 바뀔 때까지 등록해 둔다(getWrap 이 조회한다).
        this.reconnectionAttempts.delete(databaseName);
        this.reconnectionCooldowns.delete(databaseName);

        // 개발 모드에서 더 적극적인 캐시 클리어
        if (process.env.NODE_ENV === 'development') {
            const config = this.configs.get(databaseName);
            if (config) {
                const clientPath = path.join(getAppDbBasePath(), databaseName, 'client');
                const normalizedClientPath = clientPath.replace(/\\/g, '/');

                // Clear all cached modules related to this client (cross-platform)
                Object.keys(require.cache).forEach((key) => {
                    const normalizedKey = key.replace(/\\/g, '/');
                    if (
                        normalizedKey.includes(normalizedClientPath) ||
                        normalizedKey.includes(`/db/${databaseName}/client`) ||
                        normalizedKey.includes(`\\db\\${databaseName}\\client`)
                    ) {
                        delete require.cache[key];
                        log.Silly(`Cleared cache for: ${key}`);
                    }
                });

                // Also clear any related prisma cache but be more selective
                Object.keys(require.cache).forEach((key) => {
                    const normalizedKey = key.replace(/\\/g, '/');
                    if (
                        normalizedKey.includes(`/db/${databaseName}/`) &&
                        (normalizedKey.includes('@prisma') || normalizedKey.includes('prisma'))
                    ) {
                        delete require.cache[key];
                        log.Silly(`Cleared Prisma cache for: ${key}`);
                    }
                });
            }
        }

        // Process the database folder again to recreate the client
        try {
            const dbPath = getAppDbBasePath();
            await this.processDatabaseFolder(databaseName, dbPath);
            log.Info(`Client refreshed for database: ${databaseName}`);
        } catch (error) {
            log.Error(`Failed to refresh client for database: ${databaseName}`, { error });
            throw error;
        }
    }

    /**
     * Development mode: Verify client integrity and regenerate if needed
     */
    public async verifyAndRefreshClientIfNeeded(databaseName: string): Promise<boolean> {
        if (process.env.NODE_ENV !== 'development') {
            return true; // Skip verification in production
        }

        try {
            const config = this.configs.get(databaseName);
            if (!config) {
                log.Warn(`Database config not found for: ${databaseName}`);
                return false;
            }

            const clientPath = path.join(getAppDbBasePath(), databaseName, 'client');
            const schemaPath = path.join(getAppDbBasePath(), databaseName, 'schema.prisma');

            // Check if schema file exists
            if (!fs.existsSync(schemaPath)) {
                log.Error(`Schema file not found: ${schemaPath}`);
                return false;
            }

            // Check if client files exist
            const clientIndexPath = path.join(clientPath, 'index.js');
            const clientIndexTsPath = path.join(clientPath, 'index.d.ts');

            if (!fs.existsSync(clientIndexPath) || !fs.existsSync(clientIndexTsPath)) {
                log.Info(`Client files missing for ${databaseName}, regenerating...`);

                // Try to regenerate the client
                const { spawn } = require('child_process');
                // Windows 의 npx 는 .cmd 라 셸이 필요하고, 셸에 넘기는 경로는 따옴표로 감싸야 한다.
                const useShell = process.platform === 'win32';
                const schemaArg = `--schema=${schemaPath}`;
                return new Promise((resolve) => {
                    const generateProcess = spawn(
                        'npx',
                        ['prisma', 'generate', useShell ? `"${schemaArg}"` : schemaArg],
                        {
                            stdio: 'inherit',
                            shell: useShell,
                        },
                    );

                    generateProcess.on('close', async (code: number | null) => {
                        if (code === 0) {
                            log.Debug(`Client regenerated for ${databaseName}`);
                            try {
                                await this.forceRefreshClient(databaseName);
                                resolve(true);
                            } catch (error) {
                                log.Error(`Failed to refresh after regeneration: ${error}`);
                                resolve(false);
                            }
                        } else {
                            log.Error(`Failed to regenerate client for ${databaseName}`);
                            resolve(false);
                        }
                    });
                });
            }

            // Check if current client is working
            const client = this.databases.get(databaseName);
            if (!client) {
                log.Debug(`Client not loaded for ${databaseName}, refreshing...`);
                await this.forceRefreshClient(databaseName);
                return this.databases.has(databaseName);
            }

            return true;
        } catch (error) {
            log.Error(`Client verification failed for ${databaseName}:`, error);
            return false;
        }
    }

    /**
     * Dynamically extend the DatabaseClientMap interface with the actual client type
     */
    private extendDatabaseClientMap(databaseName: string, ClientType: any): void {
        // Store the client type for runtime access and type information
        this.clientTypes.set(databaseName, ClientType);

        // Create a runtime type registry for better type inference
        if (!(globalThis as any).__prismaClientTypes) {
            (globalThis as any).__prismaClientTypes = {};
        }
        (globalThis as any).__prismaClientTypes[databaseName] = ClientType;
    }
}

// Export a default instance for easy access
export const prismaManager = PrismaManager.getInstance();
