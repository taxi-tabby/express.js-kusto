import { Express, RequestHandler, Router } from 'express';
import fs from 'fs';
import path from 'path';
import { log } from '@ext/winston';
import { normalizeSlash, getElapsedTimeInString } from '@ext/util';
import { DocumentationGenerator } from '@lib/devtools/documentation/documentationGenerator';
import { defaultGlobalMiddleware } from '@lib/http/routing/globalMiddleware';
import { BootFailure, BootFailureItem } from '@lib/data/bootFailure';

/**
 * 라우트 폴더의 모듈(`route.ts` · `middleware.ts`) 하나를 싣지 못했다는 실패 — 어느 파일인지를 싣는다.
 * `loadRoutes()` 가 이것들을 끝까지 모아 `BootFailure`(stage `'route'`)로 던진다.
 */
class RouteModuleLoadError extends Error {
    constructor(
        public readonly file: string,
        public readonly cause: unknown,
    ) {
        super(`${file}: ${cause instanceof Error ? cause.message : String(cause)}`);
        this.name = 'RouteModuleLoadError';
        Object.setPrototypeOf(this, RouteModuleLoadError.prototype);
    }
}

/** 빌드 라우트 맵 import 실패에서, 원인 스택이 가리키는 라우트 모듈 경로를 고른다(없으면 맵 자체). */
const ROUTES_MAP_MODULE = '@core/tmp/routes-map';
export function routeModuleFromStack(error: unknown): string {
    const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack : '';
    const m = stack.match(
        /(?:src[\\/])?app[\\/]routes[\\/][^\s():]*?(?:route|middleware)\.(?:ts|js)/,
    );
    return m ? m[0].replace(/\\/g, '/') : ROUTES_MAP_MODULE;
}

// Webpack 빌드 환경에서 자동 생성된 라우트 맵 가져오기 (빌드 타임에 생성된 파일)
let routesMap: Record<string, Router> = {};
let middlewaresMap: Record<string, any[]> = {};
let directoryStructure: Record<string, string[]> = {};

/** 빌드 라우트 맵 모듈의 모양(`generate-routes-map.js` 가 생성). */
interface RouteMapModule {
    routesMap: Record<string, Router>;
    middlewaresMap: Record<string, any[]>;
    directoryStructure: Record<string, string[]>;
}

/** 실제 빌드 라우트 맵 import — webpack 이 정적으로 볼 수 있게 리터럴 경로로 둔다. */
function importRouteMap(): Promise<RouteMapModule> {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore - 런타임에 생성되는 파일이므로 TypeScript가 찾을 수 없음
    return import('@core/tmp/routes-map');
}

/**
 * 동적 라우트 맵 로드 함수 (빌드 모드 전용). `importer` 는 시험용 주입점이다 — 기본값이 실제 import.
 */
export async function loadDynamicRouteMap(
    importer: () => Promise<RouteMapModule> = importRouteMap,
): Promise<void> {
    if (process.env.WEBPACK_BUILD !== 'true') {
        return;
    }

    try {
        log.Silly(`Loading dynamic route map in webpack build...`);
        const routeMapModule = await importer();
        routesMap = routeMapModule.routesMap;
        middlewaresMap = routeMapModule.middlewaresMap;
        directoryStructure = routeMapModule.directoryStructure;

        // virtualFS 업데이트
        virtualFS.routes = routesMap;
        virtualFS.middlewares = middlewaresMap;
        virtualFS.structure = directoryStructure;

        log.Silly(
            `Successfully loaded dynamic route map with ${Object.keys(routesMap).length} routes`,
        );
    } catch (error) {
        // **빈 맵으로 강등하지 않는다.** 빌드 라우트 맵은 모든 route/middleware 모듈을 정적 import 하므로
        // 모듈 하나가 최상위에서 던지면(옛 Express 4 경로 문법, 소비되지 않은 WITH() 의 build() 등)
        // 맵 전체 import 가 실패한다. 예전엔 여기서 빈 맵으로 이어 가서 라우트가 전부 사라진 채
        // 서버가 떴고, readiness 는 Prisma 만 보므로 /healthz 는 200 이었다. 부팅을 멈춘다.
        throw new BootFailure([{ stage: 'route', name: routeModuleFromStack(error), error }]);
    }
}

// Webpack 빌드 환경을 위한 가상 파일 시스템 구조
interface VirtualFileSystem {
    routes: Record<string, any>; // 라우트 파일들
    middlewares: Record<string, any[]>; // 미들웨어 파일들
    structure: Record<string, string[]>; // 디렉토리 구조
}

// 가상 파일 시스템 (Webpack 빌드 환경용)
const virtualFS: VirtualFileSystem = {
    routes: routesMap,
    middlewares: middlewaresMap,
    structure: directoryStructure,
};

/**
 * 환경에 따른 파일 확장자 반환
 */
function getFileExtension(): string {
    // 빌드 환경에서도 .ts 파일을 사용 (webpack이 복사한 .ts 파일들)
    return '.ts';
}

/**
 * 환경에 따른 라우트 디렉토리 경로 반환
 */
function getRoutesDirectory(): string {
    if (process.env.WEBPACK_BUILD === 'true') {
        // 빌드 환경에서는 가상 파일 시스템 사용
        return '/'; // 루트 경로만 사용
    }

    // 개발 환경에서는 src/app/routes 사용
    return './src/app/routes';
}

// 🚀 캐시 시스템
const middlewareCache = new Map<string, any[]>();
const routeCache = new Map<string, Router>();
const fileExistsCache = new Map<string, boolean>();
const moduleResolutionCache = new Map<string, string>();

// 라우트 패턴 정규식
const ROUTE_PATTERNS = {
    regex: /^\[\^(.+)\]$/,
    dynamic: /^\.\.\[\^(.+)\]$/,
    namedParam: /^\[(.+)\]$/,
} as const;

interface DirectoryInfo {
    path: string;
    /** 이 폴더 하나의 URL 세그먼트 (`me` / `:userId` / `*rest`). 루트는 빈 문자열. */
    segment: string;
    /** 루트부터 이 폴더까지의 전체 URL 경로. */
    parentRoute: string;
    children: DirectoryInfo[];
    hasMiddleware: boolean;
    hasRoute: boolean;
}

/**
 * 스마트 모듈 로더 - TypeScript alias 해석 캐싱
 */
function smartRequire(filePath: string): any {
    const resolvedPath = path.resolve(filePath);

    if (moduleResolutionCache.has(resolvedPath)) {
        const cachedPath = moduleResolutionCache.get(resolvedPath)!;
        return require(cachedPath);
    }

    try {
        const actualPath = require.resolve(resolvedPath);
        moduleResolutionCache.set(resolvedPath, actualPath);
        return require(actualPath);
    } catch (_error: any) {
        moduleResolutionCache.set(resolvedPath, resolvedPath);
        return require(resolvedPath);
    }
}

/**
 * 파일 존재 확인 (캐싱) - 빌드 환경에서는 가상 파일 시스템 사용
 */
function fileExists(filePath: string): boolean {
    if (fileExistsCache.has(filePath)) {
        return fileExistsCache.get(filePath)!;
    }

    // Webpack 빌드 환경에서는 가상 파일 시스템 사용
    if (process.env.WEBPACK_BUILD === 'true') {
        // 가상 경로 변환
        const virtualPath = convertToVirtualPath(filePath);

        // 라우트 파일 확인
        if (virtualPath.endsWith('/route')) {
            const routePath = virtualPath.replace(/\/route$/, '');
            const exists = virtualFS.routes[routePath] !== undefined;
            fileExistsCache.set(filePath, exists);
            return exists;
        }

        // 미들웨어 파일 확인
        if (virtualPath.endsWith('/middleware')) {
            const middlewarePath = virtualPath.replace(/\/middleware$/, '');
            const exists = virtualFS.middlewares[middlewarePath] !== undefined;
            fileExistsCache.set(filePath, exists);
            return exists;
        }

        // 디렉토리 확인
        const exists = virtualFS.structure[virtualPath] !== undefined;
        fileExistsCache.set(filePath, exists);
        return exists;
    }

    // 개발 환경에서는 실제 파일 시스템 사용
    try {
        fs.accessSync(filePath);
        fileExistsCache.set(filePath, true);
        return true;
    } catch (error: any) {
        // ENOENT 만 "없음" 으로 캐시. 권한 거부 등은 경고 로그를 남긴다.
        if (error?.code !== 'ENOENT') {
            log.Warn(`Abnormal fs error during fileExists check: ${filePath}`, {
                code: error?.code,
                message: error?.message,
            });
        }
        fileExistsCache.set(filePath, false);
        return false;
    }
}

/** 실제 파일 시스템의 라우트 뿌리를 가리키는 접두사. 이것이 없는 절대 경로는 로더 자신이 만든 가상 경로다. */
const REAL_ROUTES_ROOT_MARKERS = ['/src/app/routes/', '/app/routes/'] as const;

/**
 * 실제 파일 경로를 가상 경로로 변환
 *
 * **빌드 모드의 로더는 자기가 만든 경로를 다시 받는다.** `getRoutesDirectory()` 가 `/` 를 주므로
 * `scanDirectories` · `loadRoute` · `collectMiddlewares` 가 건네는 경로는 `/api/app/android/route.ts` 처럼
 * 이미 가상 경로다. 그런 경로에 아래의 실제 파일 시스템 접두사 추측 — `/routes/` 뒤를 자르기, 마지막
 * `/app/` 또는 `/src/` 뒤만 남기기 — 을 적용하면 `app` · `src` · `routes` 라는 이름의 라우트 폴더가 깎인다
 * (예: `/api/app/android` 가 `/android` 가 되어 라우트가 등록되지 않고 404 가 난다. 개발 모드는 실제 FS 를
 * 읽으므로 이 문제가 드러나지 않는다). 그래서 실제 뿌리 접두사(`REAL_ROUTES_ROOT_MARKERS`)가 없는 절대 경로는
 * 파일 이름만 떼고 그대로 돌려준다. 추측 분기들은 그 아래에 남아 상대 경로나 드라이브 문자가 붙은 경로만 받는다.
 */
export function convertToVirtualPath(filePath: string): string {
    if (process.env.WEBPACK_BUILD !== 'true') {
        return filePath;
    }

    // 경로 정규화: 백슬래시를 슬래시로 변환하고 연속 슬래시 제거
    let normalizedPath = filePath.replace(/\\/g, '/').replace(/\/+/g, '/');

    // 이미 가상 경로인 절대 경로 — 파일 이름만 뗀다(위 주석).
    if (
        normalizedPath.startsWith('/') &&
        !REAL_ROUTES_ROOT_MARKERS.some((m) => normalizedPath.includes(m))
    ) {
        const bare = normalizedPath.replace(/\/(route|middleware)\.(ts|js)$/, '');
        return bare === '' ? '/' : bare;
    }

    // 라우트 파일인 경우 (route.ts)
    if (normalizedPath.endsWith('/route.ts') || normalizedPath.endsWith('/route.js')) {
        const pathWithoutFile = normalizedPath.replace(/\/route\.(ts|js)$/, '');

        // 절대 경로를 상대 경로로 변환
        if (pathWithoutFile.includes('/app/routes/')) {
            const relativePath = pathWithoutFile.split('/app/routes/')[1] || '';
            const result = relativePath ? `/${relativePath}` : '/';
            return result;
        }

        if (pathWithoutFile.includes('/src/app/routes/')) {
            const relativePath = pathWithoutFile.split('/src/app/routes/')[1] || '';
            const result = relativePath ? `/${relativePath}` : '/';
            return result;
        }

        if (pathWithoutFile.includes('/routes/')) {
            const relativePath = pathWithoutFile.split('/routes/')[1] || '';
            const result = relativePath ? `/${relativePath}` : '/';
            return result;
        }

        // 경로에서 routes 이후의 전체 경로 추출
        const parts = pathWithoutFile.split('/').filter(Boolean);
        const routesIndex = parts.lastIndexOf('routes');
        if (routesIndex !== -1 && routesIndex < parts.length - 1) {
            const relativePath = parts.slice(routesIndex + 1).join('/');
            const result = `/${relativePath}`;
            return result;
        }

        // routes가 없는 경우에도 전체 경로 시도 (app, src 등이 포함된 절대 경로인 경우)
        // Windows 드라이브 문자 제거 (C:, D: 등)
        let cleanPath = pathWithoutFile.replace(/^[A-Za-z]:/, '');

        // 시작 슬래시 정규화
        if (!cleanPath.startsWith('/')) {
            cleanPath = '/' + cleanPath;
        }

        // app이나 src 디렉토리 이후의 경로만 추출
        if (cleanPath.includes('/app/')) {
            const appIndex = cleanPath.lastIndexOf('/app/');
            cleanPath = cleanPath.substring(appIndex + 5); // '/app/' 이후
        } else if (cleanPath.includes('/src/')) {
            const srcIndex = cleanPath.lastIndexOf('/src/');
            cleanPath = cleanPath.substring(srcIndex + 5); // '/src/' 이후
        }

        // 시작 슬래시 보장
        const result = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
        return result;
    }

    // 미들웨어 파일인 경우 (middleware.ts)
    if (normalizedPath.endsWith('/middleware.ts') || normalizedPath.endsWith('/middleware.js')) {
        const pathWithoutFile = normalizedPath.replace(/\/middleware\.(ts|js)$/, '');

        // 절대 경로를 상대 경로로 변환
        if (pathWithoutFile.includes('/app/routes/')) {
            const relativePath = pathWithoutFile.split('/app/routes/')[1] || '';
            return relativePath ? `/${relativePath}` : '/';
        }

        if (pathWithoutFile.includes('/src/app/routes/')) {
            const relativePath = pathWithoutFile.split('/src/app/routes/')[1] || '';
            return relativePath ? `/${relativePath}` : '/';
        }

        if (pathWithoutFile.includes('/routes/')) {
            const relativePath = pathWithoutFile.split('/routes/')[1] || '';
            return relativePath ? `/${relativePath}` : '/';
        }

        // 경로에서 routes 이후의 전체 경로 추출
        const parts = pathWithoutFile.split('/').filter(Boolean);
        const routesIndex = parts.lastIndexOf('routes');
        if (routesIndex !== -1 && routesIndex < parts.length - 1) {
            const relativePath = parts.slice(routesIndex + 1).join('/');
            return `/${relativePath}`;
        }
    }

    // 일반 디렉토리 경로 처리
    if (normalizedPath.includes('/app/routes/')) {
        const relativePath = normalizedPath.split('/app/routes/')[1] || '';
        return relativePath ? `/${relativePath}` : '/';
    }

    if (normalizedPath.includes('/src/app/routes/')) {
        const relativePath = normalizedPath.split('/src/app/routes/')[1] || '';
        return relativePath ? `/${relativePath}` : '/';
    }

    // 이미 루트 경로인 경우 그대로 반환
    if (normalizedPath === '/' || normalizedPath === '') {
        return '/';
    }

    // 기타 경로: 시작의 점이나 슬래시 제거
    normalizedPath = normalizedPath.replace(/^\.\//, '');

    return `/${normalizedPath}`;
}

/**
 * 폴더명 segment 를 Express URL segment 로 변환 (Express 5 / path-to-regexp v8 문법).
 * `..[^name]` → `*name` (wildcard — 한 개 이상의 세그먼트, `req.params.name` 은 `string[]`)
 * `[^name]` → `:name` (한 세그먼트. v8 은 문자열 경로 안의 정규식 `([^/]+)` 를 거부하며,
 *   `:name` 이 이미 `/` 를 넘지 않는 한 세그먼트라 같은 의미다)
 * `[name]` → `:name` (named param)
 * 그 외는 그대로 반환.
 *
 * 매칭 우선순위는 buildRoutePath 의 기존 inline 분기 순서 (regex → dynamic → namedParam) 를
 * 그대로 유지한다. ROUTE_PATTERNS 의 정규식 정의를 사용.
 */
export function convertFolderToUrlSegment(folder: string): string {
    const regexMatch = folder.match(ROUTE_PATTERNS.regex);
    const dynamicMatch = folder.match(ROUTE_PATTERNS.dynamic);
    const namedMatch = folder.match(ROUTE_PATTERNS.namedParam);

    if (regexMatch) return `:${regexMatch[1]}`;
    if (dynamicMatch) return `*${dynamicMatch[1]}`;
    if (namedMatch) return `:${namedMatch[1]}`;
    return folder;
}

/**
 * 라우트 경로 생성
 */
function buildRoutePath(parentRoute: string, dirName: string): string {
    return `${parentRoute}/${convertFolderToUrlSegment(dirName)}`;
}

/**
 * 디렉토리 스캔 - 빌드 환경에서는 가상 파일 시스템 사용
 */
function getDirectories(dir: string): string[] {
    // Webpack 빌드 환경에서는 가상 파일 시스템 사용
    if (process.env.WEBPACK_BUILD === 'true') {
        const virtualPath = convertToVirtualPath(dir);
        return virtualFS.structure[virtualPath] || [];
    }

    // 개발 환경에서는 실제 파일 시스템 사용
    try {
        return fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch (error: any) {
        // ENOENT 는 "없음" 으로 처리. 권한 거부 등은 라우트 누락의 흔적이라 경고.
        if (error?.code !== 'ENOENT') {
            log.Warn(`Abnormal directory read failure: ${dir}`, {
                code: error?.code,
                message: error?.message,
            });
        }
        return [];
    }
}

/**
 * 미들웨어 로드 - 빌드 환경에서는 가상 파일 시스템 사용
 */
function loadMiddleware(dir: string): any[] {
    if (middlewareCache.has(dir)) {
        return middlewareCache.get(dir)!;
    }

    // Webpack 빌드 환경에서는 가상 파일 시스템 사용
    if (process.env.WEBPACK_BUILD === 'true') {
        const virtualPath = convertToVirtualPath(dir);
        const middlewares = virtualFS.middlewares[virtualPath] || [];

        // 빌드 환경에서는 이미 로드된 미들웨어 배열이므로 배열의 길이를 정확히 측정
        const result = Array.isArray(middlewares) ? middlewares : middlewares ? [middlewares] : [];
        middlewareCache.set(dir, result);
        return result;
    }

    // 개발 환경에서는 실제 파일 시스템 사용
    const fileExt = getFileExtension();
    const middlewarePath = path.join(dir, `middleware${fileExt}`);

    if (!fileExists(middlewarePath)) {
        middlewareCache.set(dir, []);
        return [];
    }

    try {
        // 개발 환경에서만 캐시 무효화
        if (process.env.NODE_ENV === 'development') {
            delete require.cache[path.resolve(middlewarePath)];
        }
        const middlewares = smartRequire(middlewarePath);
        const result =
            middlewares && middlewares.default
                ? Array.isArray(middlewares.default)
                    ? middlewares.default
                    : [middlewares.default]
                : Array.isArray(middlewares)
                  ? middlewares
                  : [middlewares];

        middlewareCache.set(dir, result);
        return result;
    } catch (error) {
        // 폴더 middleware.ts 는 대개 그 아래 라우트의 가드다 — 실패를 빈 배열로 삼키면 가드 없이
        // 라우트가 열린다(fail-open). 부팅 실패로 올린다(`loadRoutes` 가 모아 BootFailure 로 던진다).
        throw new RouteModuleLoadError(middlewarePath, error);
    }
}

/**
 * 라우트 파일 로드 - 빌드 환경에서는 가상 파일 시스템 사용
 */
function loadRoute(filePath: string): Router {
    if (routeCache.has(filePath)) {
        return routeCache.get(filePath)!;
    }

    // Webpack 빌드 환경에서는 가상 파일 시스템 사용
    if (process.env.WEBPACK_BUILD === 'true') {
        // 경로에서 route.ts 부분을 제거하고 가상 경로로 변환
        let virtualPath = convertToVirtualPath(filePath);
        if (virtualPath.endsWith('/route')) {
            virtualPath = virtualPath.replace(/\/route$/, '');
        } else if (virtualPath.endsWith('.ts') || virtualPath.endsWith('.js')) {
            virtualPath = virtualPath.replace(/\.(ts|js)$/, '');
        }

        // 경로에서 연속된 슬래시 제거
        virtualPath = virtualPath.replace(/\/+/g, '/');

        // 정확한 경로로 먼저 시도
        if (virtualFS.routes[virtualPath]) {
            const route = virtualFS.routes[virtualPath];
            routeCache.set(filePath, route);
            return route;
        }

        // 다양한 경로 형식 시도
        const alternativePaths = [
            virtualPath,
            virtualPath.replace(/^\//, ''), // 시작 슬래시 제거
            `/${virtualPath.replace(/^\//, '')}`, // 시작 슬래시 보장
            virtualPath.replace(/\/+/g, '/'), // 중복 슬래시 제거
        ];

        // 라우트 맵에 등록된 모든 키를 체크하여 비슷한 경로가 있는지 확인
        const _availableRoutes = Object.keys(virtualFS.routes);

        for (const altPath of alternativePaths) {
            if (virtualFS.routes[altPath]) {
                const route = virtualFS.routes[altPath];
                routeCache.set(filePath, route);
                return route;
            }
        }

        // 확인용: 모든 디렉토리 구조 출력

        throw new Error(`Failed to load route from virtual FS: ${virtualPath}`);
    }

    // 개발 환경에서는 실제 파일 시스템 사용
    // 개발 환경에서만 캐시 무효화
    if (process.env.NODE_ENV === 'development') {
        delete require.cache[path.resolve(filePath)];
    }
    try {
        const route = smartRequire(filePath)?.default || smartRequire(filePath);
        if (!route || typeof route !== 'function') {
            throw new Error(`Route file does not export a valid router: ${filePath}`);
        }
        routeCache.set(filePath, route);
        return route;
    } catch (error) {
        throw new RouteModuleLoadError(filePath, error);
    }
}

/**
 * 전체 디렉토리 구조 스캔 - 빌드 환경에서는 가상 파일 시스템 사용
 */
function scanDirectories(rootDir: string): DirectoryInfo[] {
    // Webpack 빌드 환경에서는 가상 파일 시스템 구조 생성
    if (process.env.WEBPACK_BUILD === 'true') {
        const directories: DirectoryInfo[] = [];
        const queue: Array<{
            path: string;
            segment: string;
            parentRoute: string;
            parent?: DirectoryInfo;
        }> = [{ path: '/', segment: '', parentRoute: '' }];

        // BFS로 가상 파일 구조 탐색
        while (queue.length > 0) {
            const current = queue.shift()!;
            const virtualPath = current.path;

            const dirInfo: DirectoryInfo = {
                path: virtualPath,
                segment: current.segment,
                parentRoute: current.parentRoute,
                children: [],
                hasMiddleware: virtualFS.middlewares[virtualPath] !== undefined,
                hasRoute: virtualFS.routes[virtualPath] !== undefined,
            };

            directories.push(dirInfo);
            current.parent?.children.push(dirInfo);

            // 하위 디렉토리 추가
            const subdirs = virtualFS.structure[virtualPath] || [];
            for (const subdir of subdirs) {
                const childPath = `${virtualPath}${virtualPath === '/' ? '' : '/'}${subdir}`;
                const routePath = buildRoutePath(current.parentRoute, subdir);

                queue.push({
                    path: childPath,
                    segment: convertFolderToUrlSegment(subdir),
                    parentRoute: routePath,
                    parent: dirInfo,
                });
            }
        }

        return directories;
    }

    // 개발 환경에서는 실제 파일 시스템 스캔
    const directories: DirectoryInfo[] = [];
    const queue: Array<{
        dir: string;
        segment: string;
        parentRoute: string;
        parent?: DirectoryInfo;
    }> = [{ dir: rootDir, segment: '', parentRoute: '' }];

    const fileExt = getFileExtension();

    while (queue.length > 0) {
        const current = queue.shift()!;

        const dirInfo: DirectoryInfo = {
            path: current.dir,
            segment: current.segment,
            parentRoute: current.parentRoute,
            children: [],
            hasMiddleware: fileExists(path.join(current.dir, `middleware${fileExt}`)),
            hasRoute: fileExists(path.join(current.dir, `route${fileExt}`)),
        };

        directories.push(dirInfo);
        current.parent?.children.push(dirInfo);

        // 하위 디렉토리 추가
        const subdirs = getDirectories(current.dir);
        for (const subdir of subdirs) {
            const fullPath = path.join(current.dir, subdir);
            const routePath = buildRoutePath(current.parentRoute, subdir);

            queue.push({
                dir: fullPath,
                segment: convertFolderToUrlSegment(subdir),
                parentRoute: routePath,
                parent: dirInfo,
            });
        }
    }

    return directories;
}

/** 형제 폴더의 등록 순서: 고정 이름 → 동적(`:name`) → 와일드카드(`*name`). 같은 종류는 이름순. */
function compareSiblings(a: DirectoryInfo, b: DirectoryInfo): number {
    const rank = (d: DirectoryInfo): number =>
        d.segment.startsWith('*') ? 2 : d.segment.startsWith(':') ? 1 : 0;
    return rank(a) - rank(b) || (a.segment < b.segment ? -1 : a.segment > b.segment ? 1 : 0);
}

/** Express 는 인자 4개(err,req,res,next) 함수만 에러 핸들러로 취급한다 — 일반 미들웨어와 가른다. */
function splitErrorHandlers(middlewares: unknown[]): {
    pre: RequestHandler[];
    errorHandlers: RequestHandler[];
} {
    const isErrorHandler = (m: unknown): boolean => typeof m === 'function' && m.length === 4;
    const flat = middlewares.flat(Infinity) as RequestHandler[];
    return {
        pre: flat.filter((m) => !isErrorHandler(m)),
        errorHandlers: flat.filter(isErrorHandler),
    };
}

/** 이 폴더나 그 아래에 등록할 것이 하나라도 있는가. */
function hasModules(dir: DirectoryInfo): boolean {
    return dir.hasRoute || dir.hasMiddleware || dir.children.some(hasModules);
}

/**
 * 🚀 클린 라우트 로더 V6. `importer` 는 빌드 모드 라우트 맵의 시험용 주입점이다.
 */
async function loadRoutes(
    app: Express,
    dir?: string,
    importer?: () => Promise<RouteMapModule>,
): Promise<void> {
    const startTime = process.hrtime();

    // Webpack 빌드 환경에서는 먼저 동적 라우트 맵 로드 (실패는 BootFailure 로 부팅을 멈춘다)
    await loadDynamicRouteMap(importer);

    // **라우트 모듈 실패는 부팅 실패다.** 예전엔 route.ts 하나가 던지면 로그만 남기고 그 파일을
    // 건너뛰어 해당 라우트가 조용히 404 가 됐고(가드 middleware.ts 실패는 가드 없이 열렸다),
    // `/healthz` 는 ready 였다. 끝까지 싣고 모아서 한 번에 던진다 — 깨진 파일을 한 번에 다 본다.
    const failures: BootFailureItem[] = [];
    const recordFailure = (error: unknown, fallbackName: string): void => {
        const name = error instanceof RouteModuleLoadError ? error.file : fallbackName;
        const cause = error instanceof RouteModuleLoadError ? error.cause : error;
        if (failures.some((f) => f.name === name)) return;
        failures.push({ stage: 'route', name, error: cause });
    };
    const throwIfFailed = (): void => {
        // 로그는 Core.loadRoutes(`Failed to load routes`)와 진입점(`BOOT REFUSED`)이 남긴다.
        if (failures.length > 0) throw new BootFailure(failures);
    };

    // 환경에 맞는 라우트 디렉토리 사용
    const routesDir = dir || getRoutesDirectory();

    log.Route(`Starting Clean V6 route loader: ${routesDir}`);
    log.Route(
        `Environment: ${process.env.WEBPACK_BUILD === 'true' ? 'Build (Production)' : 'Development'}`,
    );
    log.Route(`File extension: ${getFileExtension()}`);

    try {
        // 1. 디렉토리 구조 스캔
        const directories = scanDirectories(routesDir);
        const routeDirectories = directories.filter((d) => d.hasRoute);

        log.Route(
            `Found ${directories.length} directories, ${routeDirectories.length} routes in ${routesDir}`,
        );

        if (routeDirectories.length === 0) {
            // early-return 하지 않는다: 라우트가 없어도 전역 미들웨어/에러 핸들러는 등록되어야 한다.
            // (아래 라우트 preload/등록 루프는 빈 배열이라 자연히 no-op 이 된다.)
            log.Warn(`No routes found in ${routesDir} — registering global middleware only`);
        }

        // 1.5. 전역 미들웨어 먼저 등록 (최상위 middleware.ts)
        // P1-7: Express 는 arity 4(err,req,res,next) 함수만 에러 핸들러로 취급한다.
        //       에러 핸들러가 라우트보다 먼저 mount 되면 라우트에서 던진 에러를 못 잡으므로,
        //       pre-미들웨어와 에러 핸들러를 분리하여 에러 핸들러는 라우트 등록 이후 맨 뒤에 mount 한다.
        const rootDirectory = directories.find((d) => d.parentRoute === '');
        let rootMiddlewares: any[] = [];
        try {
            rootMiddlewares =
                rootDirectory && rootDirectory.hasMiddleware
                    ? loadMiddleware(rootDirectory.path)
                    : [];
        } catch (error) {
            // 전역 정책 middleware.ts 실패를 기본 정책으로 바꿔치기하지 않는다 — 부팅 실패.
            recordFailure(error, rootDirectory?.path ?? routesDir);
        }

        // app/routes/middleware.ts 의 pre-미들웨어(정책)와 4-arg 에러 핸들러를 분리.
        const { pre: preMiddlewares, errorHandlers: globalErrorMiddlewares } =
            splitErrorHandlers(rootMiddlewares);

        if (preMiddlewares.length > 0) {
            // 사용자가 정의한 글로벌 정책 스택 사용.
            app.use(...preMiddlewares);
            log.Route(
                `Global middlewares registered: ${preMiddlewares.length} pre + ${globalErrorMiddlewares.length} error handler(s)`,
            );
        } else {
            // 정책 미들웨어가 없으면(파일 없음·빈 배열·에러 핸들러만) 프레임워크 기본 정책 적용(safe default).
            // helmet/CORS/body 누락으로 인한 footgun 방지. (필수 — req.kusto/clientIp/전역 에러 — 는 Core 소유.)
            app.use(...defaultGlobalMiddleware());
            log.Route(
                `Applied defaultGlobalMiddleware() (no app policy middleware) + ${globalErrorMiddlewares.length} error handler(s)`,
            );
        }

        // 2. 모든 라우트 모듈과 폴더 미들웨어를 먼저 싣는다 (깨진 파일을 한 번에 다 본다)
        const fileExt = getFileExtension();
        const routeModules = new Map<string, Router>();
        const folderMiddlewares = new Map<string, unknown[]>();
        for (const dirInfo of directories) {
            if (dirInfo.hasMiddleware && dirInfo !== rootDirectory) {
                try {
                    folderMiddlewares.set(dirInfo.path, loadMiddleware(dirInfo.path));
                } catch (error) {
                    recordFailure(error, path.join(dirInfo.path, `middleware${fileExt}`));
                }
            }
            if (dirInfo.hasRoute) {
                const routeFilePath = path.join(dirInfo.path, `route${fileExt}`);
                try {
                    routeModules.set(dirInfo.path, loadRoute(routeFilePath));
                    log.Debug(`Loaded: ${routeFilePath}`);
                } catch (error) {
                    recordFailure(error, routeFilePath);
                }
            }
        }
        throwIfFailed();

        // 3. 폴더 트리를 따라 등록한다.
        //    폴더마다 라우터 하나를 만들어 부모 안의 자기 세그먼트에 건다. 그 안의 순서는
        //    폴더 middleware.ts → 자식 폴더(고정 → 동적 → 와일드카드) → 자기 route.ts → 폴더의 에러 핸들러.
        //    - 미들웨어가 폴더 경로에 한 번만 걸리므로 하위 경로 전체를 덮고, `req.path` 는 늘 폴더 기준이다.
        //    - 자기 route.ts 는 자식 뒤에 온다: 앞에 두면 루트의 NOTFOUND 나 `/:id` 가 자식 폴더를 가린다.
        //    - 폴더 라우터 안에 가두므로 에러 핸들러가 형제 폴더의 오류를 가로채지 않는다.
        const mountRoute = (parent: Pick<Router, 'use'>, dirInfo: DirectoryInfo): void => {
            const route = routeModules.get(dirInfo.path);
            if (!route) return;
            const routePath = normalizeSlash('/' + dirInfo.parentRoute);

            // 라우트에 basePath 설정 (ExpressRouter의 setBasePath 메서드 호출)
            if ('setBasePath' in route && typeof (route as any).setBasePath === 'function') {
                (route as any).setBasePath(routePath);
            }

            // 문서화 경로 업데이트를 위해 등록 전후의 라우트 수를 비교한다.
            const routeCountBefore = DocumentationGenerator.getRouteCount();
            parent.use('/', route);
            const routeCountAfter = DocumentationGenerator.getRouteCount();
            if (routeCountAfter > routeCountBefore && routePath !== '/') {
                const newRouteIndices = Array.from(
                    { length: routeCountAfter - routeCountBefore },
                    (_, i) => routeCountBefore + i,
                );
                DocumentationGenerator.updateRoutePaths(routePath, newRouteIndices);
            }
            log.Route(routePath);
        };

        //    - 와일드카드 폴더(`*path`)는 남은 경로를 모두 가져가 그 안의 자식이 맞을 경로가 남지 않는다.
        //      그래서 자식을 `*path/자식` 으로 부모에 먼저 걸고, 와일드카드 폴더의 미들웨어를 함께 건다.
        const mountFolder = (
            parent: Pick<Router, 'use'>,
            dirInfo: DirectoryInfo,
            wildcard: { path: string; pre: RequestHandler[]; errorHandlers: RequestHandler[] } = {
                path: '',
                pre: [],
                errorHandlers: [],
            },
        ): void => {
            if (!hasModules(dirInfo)) return;
            const mountPath = `${wildcard.path}/${dirInfo.segment}`;
            const folder = Router({
                mergeParams: true,
                caseSensitive: app.enabled('case sensitive routing'),
            });
            const { pre, errorHandlers } = splitErrorHandlers(
                folderMiddlewares.get(dirInfo.path) ?? [],
            );
            try {
                if (pre.length > 0) folder.use(...pre);
            } catch (error) {
                recordFailure(error, path.join(dirInfo.path, `middleware${fileExt}`));
            }
            for (const child of [...dirInfo.children].sort(compareSiblings)) {
                if (dirInfo.segment.startsWith('*')) {
                    mountFolder(parent, child, {
                        path: mountPath,
                        pre: [...wildcard.pre, ...pre],
                        errorHandlers: [...errorHandlers, ...wildcard.errorHandlers],
                    });
                } else {
                    mountFolder(folder, child);
                }
            }
            mountRoute(folder, dirInfo);
            if (errorHandlers.length > 0) folder.use(...errorHandlers);
            try {
                parent.use(mountPath, ...wildcard.pre, folder, ...wildcard.errorHandlers);
            } catch (error) {
                // 폴더명에서 만든 경로를 Express 5(path-to-regexp v8)가 거부하는 경우 등.
                const file = dirInfo.hasRoute
                    ? `route${fileExt}`
                    : dirInfo.hasMiddleware
                      ? `middleware${fileExt}`
                      : '';
                recordFailure(error, path.join(dirInfo.path, file));
            }
        };

        if (rootDirectory) {
            for (const child of [...rootDirectory.children].sort(compareSiblings)) {
                mountFolder(app, child);
            }
            mountRoute(app, rootDirectory);
        }

        throwIfFailed();

        // 3.5. 전역 에러 핸들러(4-arg)를 라우트 등록 이후 맨 뒤에 mount (P1-7)
        if (globalErrorMiddlewares.length > 0) {
            app.use(...globalErrorMiddlewares);
            log.Route(
                `Global error handler(s) registered after routes: ${globalErrorMiddlewares.length}`,
            );
        }

        // 4. 완료 통계
        const endTime = process.hrtime(startTime);
        const stats = getCacheStats();

        log.Route(`Clean V6 completed: ${getElapsedTimeInString(endTime)}`);
        log.Route(`   Routes: ${stats.routes}, Middlewares: ${stats.middlewares}`);
    } catch (error) {
        log.Error(`Route loading failed:`, error);
        throw error;
    }
}

/**
 * 캐시 통계
 */
function getCacheStats() {
    // 빌드 환경에서는 실제 virtualFS에서 미들웨어 수를 계산
    let actualMiddlewareCount = middlewareCache.size;

    if (process.env.WEBPACK_BUILD === 'true') {
        // 빌드 환경에서는 virtualFS.middlewares에서 실제 미들웨어 수 계산
        actualMiddlewareCount = Object.keys(virtualFS.middlewares).filter((key) => {
            const middlewares = virtualFS.middlewares[key];
            return Array.isArray(middlewares) && middlewares.length > 0;
        }).length;
    }

    return {
        routes: routeCache.size,
        middlewares: actualMiddlewareCount,
        fileStats: fileExistsCache.size,
        moduleResolutions: moduleResolutionCache.size,
    };
}

/**
 * 캐시 초기화
 */
export function clearCache(): void {
    middlewareCache.clear();
    routeCache.clear();
    fileExistsCache.clear();
    moduleResolutionCache.clear();
    log.Route(`Cache cleared`);
}

export default loadRoutes;
