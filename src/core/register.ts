/**
 * 프로젝트 ↔ 코어 계약 (leaf — 아무 코어 모듈도 import 하지 않는다).
 *
 * 코어는 `src/app` 을 import 하지 않는다. 대신 `kusto generate` 가 만든 `.kusto/generated/` 가
 *   - 아래 빈 인터페이스들을 `declare module '@core/register'` 로 채우고(타입)
 *   - `registerProject()` 로 이 프로젝트의 모듈·저장소 목록을 넘긴다(런타임)
 * 진입점(`src/index.ts`)이 다른 코어 모듈보다 먼저 그 파일을 싣는다.
 */

/* eslint-disable @typescript-eslint/no-empty-object-type -- 생성 파일이 채우는 인터페이스 */

/** DB 폴더 이름 → 생성된 Prisma 클라이언트. */
export interface ProjectDatabases {}
/** `injected.*` 의 모듈들. */
export interface Injectable {}
/** `WITH(name)` 으로 쓰는 미들웨어들. */
export interface Middleware {}
/** `*.middleware.interface.ts` 가 정한 파라미터 타입들. */
export interface MiddlewareParams {}
/** 미들웨어 이름 → `MiddlewareParams` 의 키. */
export interface MiddlewareParamMapping {}
/** `repo.getRepository(name)` 이 돌려주는 타입들. */
export interface RepositoryTypeMap {}

/* eslint-enable @typescript-eslint/no-empty-object-type */

export type DatabaseNamesUnion = keyof ProjectDatabases;
export interface DatabaseClientMap extends ProjectDatabases {
    [key: string]: any; // 타입이 생성되지 않은 데이터베이스
}
export type DatabaseName = keyof DatabaseClientMap;
export type DatabaseClientType<T extends string> = DatabaseClientMap[T];

export type ModuleName = keyof Injectable;
export type MiddlewareName = keyof Middleware;
export type MiddlewareParamName = keyof MiddlewareParams;
export type GetModuleType<T extends ModuleName> = Injectable[T];
export type GetMiddlewareType<T extends MiddlewareName> = Middleware[T];
export type GetMiddlewareParamType<T extends MiddlewareParamName> = MiddlewareParams[T];
/** 미들웨어 `T` 의 `WITH()` 두 번째 인자 타입. */
export type MiddlewareParamsFor<T> = T extends keyof MiddlewareParamMapping
    ? MiddlewareParamMapping[T] extends keyof MiddlewareParams
        ? MiddlewareParams[MiddlewareParamMapping[T]]
        : never
    : never;

export type RepositoryName = keyof RepositoryTypeMap;
export type GetRepositoryType<T extends RepositoryName> = RepositoryTypeMap[T];

/** 파일 하나를 늦게 싣는 함수. */
export type ProjectLoader = () => Promise<unknown>;

/** 빌드 라우트 맵(`generate-routes-map.js` 가 생성). */
export interface RouteMapModule {
    routesMap: Record<string, unknown>;
    middlewaresMap: Record<string, unknown[]>;
    directoryStructure: Record<string, string[]>;
}

export interface ProjectRegistration {
    /** 프로젝트 `package.json` 의 정보 — API 응답의 `meta.implementation` 과 OpenAPI 제목. */
    app: { name: string; version: string; description?: string | undefined };
    modules: Record<string, ProjectLoader>;
    middlewares: Record<string, ProjectLoader>;
    middlewareParams: Record<string, string>;
    repositories: Record<string, ProjectLoader>;
    /** 번들에서만(`.kusto/build`). 확장이 등록된 뒤 읽도록 함수로 받는다. */
    routes?: (() => Promise<RouteMapModule>) | undefined;
    /** 번들에서만(`.kusto/build`). */
    extensions?: (() => unknown) | undefined;
}

let project: Partial<ProjectRegistration> | undefined;

/** 이 프로젝트의 목록을 코어에 알린다. 다시 부르면 바꿔 끼운다. */
export function registerProject(registration: Partial<ProjectRegistration>): void {
    project = registration;
}

/** 등록된 목록. 등록 전에는 비어 있다. */
export function getProject(): Partial<ProjectRegistration> {
    return project ?? {};
}

/**
 * 등록된 목록. 등록하지 않았으면 던진다 — 모듈·저장소를 싣는 곳에서 쓴다. 빈 목록으로 넘어가면
 * 빠진 항목이 한참 뒤 요청에서야 드러난다. 등록할 것이 없는 프로그램은 `registerProject({})` 를 부른다.
 */
export function requireProject(): Partial<ProjectRegistration> {
    if (!project) {
        throw new Error(
            'No project is registered. Import .kusto/generated (created by `npm run generate`) before using the core.',
        );
    }
    return project;
}
