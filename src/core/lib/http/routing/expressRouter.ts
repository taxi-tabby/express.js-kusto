import {
    Router,
    Request,
    Response,
    RequestHandler,
    NextFunction,
    static as static_,
} from 'express';
import { createProxyMiddleware, ProxyOptions } from '@lib/http/routing/proxyMiddleware';
import multer from 'multer';
import { DocumentationGenerator } from '@lib/devtools/documentation/documentationGenerator';
import {
    RequestHandler as CustomRequestHandler,
    RequestConfig,
    ResponseConfig,
    ValidatedRequest,
} from '@lib/http/validation/requestHandler';
import {
    Injectable,
    MiddlewareName,
    MiddlewareParams,
    MIDDLEWARE_PARAM_MAPPING,
} from '@lib/types/generated-injectable-types';
import { DatabaseNamesUnion, DatabaseClientMap } from '@lib/types/generated-db-types';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';
import { prismaManager } from '@lib/data/database/prismaManager';
import { repositoryManager } from '@lib/data/database/repositoryManager';
import { kustoManager } from '@lib/data/di/kustoManager';
import {
    serialize,
    ResponseSerializer,
    applyResponseSerializer,
} from '@lib/http/serialization/serializer';
import {
    parseUuid as parseUuidImpl,
    parseString as parseStringImpl,
    parseInt_ as parseIntImpl,
} from '@lib/crud/primaryKeyParsers';
import { CrudSchemaRegistry } from '@lib/devtools/schema-api/crudSchemaRegistry';
import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { syncSchemasFromAnalyzer, registerJsonApiErrorSchema } from '@lib/devtools/documentation';
import { log } from '@ext/winston';
import '@lib/types/express-extensions';

export type HandlerFunction = (
    req: Request,
    res: Response,
    injected: Injectable,
    repo: typeof repositoryManager,
    db: typeof prismaManager,
) => void;
export type ValidatedHandlerFunction<TConfig extends RequestConfig = RequestConfig, R = any> = (
    req: ValidatedRequest<TConfig>,
    res: Response,
    injected: Injectable,
    repo: typeof repositoryManager,
    db: typeof prismaManager,
) => Promise<R> | R;
export type MiddlewareHandlerFunction = (
    req: Request,
    res: Response,
    next: NextFunction,
    injected: Injectable,
    repo: typeof repositoryManager,
    db: typeof prismaManager,
) => void;
export type ValidatedMiddlewareHandlerFunction<TConfig extends RequestConfig = RequestConfig> = (
    req: ValidatedRequest<TConfig>,
    res: Response,
    next: NextFunction,
    injected: Injectable,
    repo: typeof repositoryManager,
    db: typeof prismaManager,
) => Promise<any> | any;

/**
 * Stable capability surface that a router-driving builder/extension receives.
 * An `ExpressRouter` instance structurally satisfies this; both `CRUD()` and
 * extension-registered router methods are driven through it. Single source of
 * truth for the router context (the CRUD engine aliases this as `CrudBuilderContext`).
 */
export interface RouterContext {
    /** Express Router that routes are registered on. */
    router: Router;
    /** Current router base path (used for docs/schema registration). */
    basePath: string;
    /** CRUD schema registry (dev-mode schema registration). */
    schemaRegistry: CrudSchemaRegistry;
    /** Prisma schema analyzer (Json fields / include policy, etc.). */
    schemaAnalyzer: PrismaSchemaAnalyzer | null;
    /** Wrap a HandlerFunction into an Express-compatible handler. */
    wrapHandler(handler: HandlerFunction, serialize?: ResponseSerializer<any>): RequestHandler;
    /** Wrap a MiddlewareHandlerFunction into Express-compatible middleware. */
    wrapMiddleware(handler: MiddlewareHandlerFunction): RequestHandler;
    /** OpenAPI documentation registration helper. */
    registerDocumentation(method: string, path: string, config: any): void;
}

/**
 * Implementation of an extension-registered router method. Receives the router
 * context plus the call-site arguments; the chaining wrapper added to the
 * prototype returns the router instance so calls remain fluent.
 */
export type RouterMethodImpl = (ctx: RouterContext, ...args: any[]) => void;

/**
 * Extract model names from a Prisma client type
 * (prisma client에서 사전에 정의된 것들)
 */
type ExtractModelNames<T> = T extends { [K in keyof T]: any }
    ? Exclude<
          keyof T,
          | '$connect'
          | '$disconnect'
          | '$on'
          | '$transaction'
          | '$use'
          | '$extends'
          | '$executeRaw'
          | '$executeRawUnsafe'
          | '$queryRaw'
          | '$queryRawUnsafe'
      > &
          string
    : never;

/**
 * Extract model type from Prisma client
 * 특정 데이터베이스와 모델명에 대한 실제 모델 타입을 추출
 */
type ExtractModelType<
    TDatabase extends DatabaseNamesUnion,
    TModel extends string,
> = TDatabase extends keyof DatabaseClientMap
    ? DatabaseClientMap[TDatabase] extends {
          [K in TModel]: { create: (args: { data: infer TCreate }) => any };
      }
        ? TCreate
        : any
    : any;

/**
 * Extract model result type from Prisma client
 * 생성/수정 후 반환되는 모델 타입을 추출
 */
type ExtractModelResultType<
    TDatabase extends DatabaseNamesUnion,
    TModel extends string,
> = TDatabase extends keyof DatabaseClientMap
    ? DatabaseClientMap[TDatabase] extends {
          [K in TModel]: { create: (...args: any[]) => Promise<infer TResult> };
      }
        ? TResult
        : any
    : any;

/**
 * Extract findMany args type from Prisma client
 * INDEX 훅에서 사용할 쿼리 옵션 타입을 추출
 */
type ExtractFindManyArgsType<
    TDatabase extends DatabaseNamesUnion,
    TModel extends string,
> = TDatabase extends keyof DatabaseClientMap
    ? DatabaseClientMap[TDatabase] extends {
          [K in TModel]: { findMany: (args?: infer TArgs) => any };
      }
        ? TArgs
        : any
    : any;

/**
 * Extract findUnique args type from Prisma client
 * SHOW 훅에서 사용할 쿼리 옵션 타입을 추출
 */
type ExtractFindUniqueArgsType<
    TDatabase extends DatabaseNamesUnion,
    TModel extends string,
> = TDatabase extends keyof DatabaseClientMap
    ? DatabaseClientMap[TDatabase] extends {
          [K in TModel]: { findUnique: (args: infer TArgs) => any };
      }
        ? TArgs
        : any
    : any;

/**
 * Get available model names for a specific database
 * (Prisma에서 정적으로 모델명만 추출하기 위한 타입)
 */
type ModelNamesFor<T extends DatabaseNamesUnion> = T extends keyof DatabaseClientMap
    ? ExtractModelNames<DatabaseClientMap[T]>
    : never;

// Re-export from middlewareHelpers for convenience
export {
    MiddlewareHandlerFunction as MiddlewareHandler,
    ValidatedMiddlewareHandlerFunction as ValidatedMiddlewareHandler,
    wrapMiddleware,
    wrapValidatedMiddleware,
    wrapMiddlewares,
    wrapValidatedMiddlewares,
    injectedMiddleware,
} from '@lib/http/routing/middlewareHelpers';

// 내부 위임용 value import (P1-10b: private wrapMiddleware 가 단일 출처에 위임)
import { wrapMiddleware } from '@lib/http/routing/middlewareHelpers';

import { CrudRouteBuilder } from '@lib/crud/crudRouteBuilder';

/**
 * multipart 파라미터를 읽는 인코딩. **`filename` 이 여기에 걸려 있다.**
 *
 * 주지 않으면 multer 가 `'latin1'` 을 기본값으로 박고
 * (`multer/index.js`: `options.defParamCharset || 'latin1'`) 그대로 busboy 에 넘기며,
 * busboy 는 그 인코딩으로 모든 multipart 파라미터를 디코드한다
 * (`busboy/lib/types/multipart.js` 의 `paramDecoder`). 브라우저는 UTF-8 바이트를 보내므로
 * `스크린샷.png` 가 `ì¤í¬ë¦°ì·.png` 로 도착한다.
 *
 * **ASCII 파일명으로는 절대 드러나지 않는다** — latin1 과 UTF-8 은 0x00~0x7F 에서 바이트가
 * 같다. 그래서 ASCII 파일명만 쓰는 왕복 테스트는 이 결함을 통과시킨다 — 회귀 테스트는
 * 반드시 비 ASCII 파일명으로 단언해야 한다.
 *
 * 여덟 개의 `*_FILE` 메서드가 이 값을 공유한다. 상수 하나로 두는 이유는 같은 설명을
 * 여덟 번 복사하지 않기 위해서다 — 인코딩은 메서드마다 다를 수 있는 선택이 아니다.
 */
const MULTIPART_PARAM_CHARSET = 'utf8';

/** multer `limits` 옵션 값. */
export type FileUploadLimits = NonNullable<multer.Options['limits']>;

/**
 * 여덟 개의 `*_FILE` 메서드가 공유하는 업로드 옵션.
 *  - `limits`: multer 의 limits 전체(`fileSize`/`files`/`fields`/`parts` …). 객체이면 등록 시점에 한 번,
 *    함수 `(req) => limits` 이면 **요청마다** 해석한다(요청별 한도 — 인증 등급·쿼리에 따른 크기 제한 등).
 *  - `fileSize`: 레거시 단축 옵션. `limits.fileSize` 가 없을 때만 적용된다.
 */
export interface FileUploadOptions {
    fileSize?: number;
    limits?: FileUploadLimits | ((req: Request) => FileUploadLimits | undefined);
}

/**
 * Express 5(path-to-regexp v8) 경로 문법. v8 은 이름 없는 `*` 와 문자열 경로 안의 `?`·`(`·`)` 를
 * 거부한다 — 와일드카드에는 반드시 이름이 있어야 하고, 그 값은 세그먼트 배열(`string[]`)이다.
 *  - `SLUG_WILDCARD_PATH`: 슬러그 `'*'` — 한 개 이상의 세그먼트(`req.params.wildcard`).
 *  - `NOTFOUND_PATH`: `{...}` 가 선택 그룹이라 마운트 루트 `/` 와 모든 깊은 경로에 매치한다.
 */
const SLUG_WILDCARD_PATH = '/*wildcard';
const NOTFOUND_PATH = '/{*notFound}';

/** 라우트에 선택적으로 붙이는 OpenAPI 문서 메타데이터(verb 옵션 인자로 전달). */
export interface RouteDocOptions {
    /** Swagger operation summary(한 줄 요약). 미지정 시 "<METHOD> <path>". */
    summary?: string;
    /** 상세 설명(Markdown 가능). */
    description?: string;
    /** Swagger 그룹 태그. 미지정 시 생성자 기본 태그 > 경로 자동 파생 순으로 적용. */
    tags?: string[];
    /** operationId 직접 지정. 미지정 시 메서드+경로에서 자동 생성. */
    operationId?: string;
    /** deprecated 표시. */
    deprecated?: boolean;
    /**
     * 리터럴 세그먼트를 포함한 명시적 경로(예: `/manifest`, `/:id/manifest`).
     * 미지정 시 `/` (또는 `*_SLUG` 계열은 슬러그로부터 만들어진 경로). 동사 메서드와
     * `*_VALIDATED` 계열 양쪽 모두 이 필드로 경로를 받는다 — 단일 관례.
     * `*_SLUG`/`*_SLUG_VALIDATED` 계열에 슬러그와 함께 지정하면 등록 시점에 던진다
     * (두 경로 소스가 동시에 있으면 무엇이 이겼는지 조용히 알 수 없는 404 대신 즉시 에러).
     */
    path?: string;
}

/**
 * `WITH()` 의 일반 Express 미들웨어 래퍼용: 미들웨어가 promise 를 돌려주면(async 함수) 그 거절을
 * `next(err)` 로 넘긴다. 래퍼는 동기 try/catch 로만 감싸므로, 이게 없으면 async 가드의 거절이
 * unhandled rejection 이 되고 요청은 응답 없이 매달린다. 성공 값은 무시한다(미들웨어는 next 로 진행).
 */
function forwardRejection(result: unknown, next: NextFunction): void {
    if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
        (result as PromiseLike<unknown>).then(undefined, (error: unknown) => {
            next(error ?? new Error('WITH() middleware rejected without a reason'));
        });
    }
}

export class ExpressRouter {
    // mergeParams: true — 부모 마운트 경로의 파라미터(예: 폴더 컨벤션 `[parentId]` 의
    // `:parentId`)가 이 Router 내부 라우트에도 흘러들게 한다. 이전에는 false(Express 기본값)라,
    // 부모 세그먼트의 파라미터가 핸들러의 req.params 에 예외 없이 보이지 않았다. 부모 params 를
    // 읽지 않던 기존 라우트의 동작은 바뀌지 않는다 — 유일한 효과는 부모 params 가 새로 보이게
    // 되는 것이며, 이것이 의도한 동작이다. (같은 이름의 파라미터는 자식 쪽 값이 우선한다.)
    public router = Router({ mergeParams: true });
    // CrudRouteBuilder(CRUD 엔진)가 컨텍스트로 접근하므로 public.
    public basePath: string = '';
    /** 생성자에서 지정한 파일 기본 태그(라우트가 tags 를 안 주면 적용). */
    private defaultTag?: string | undefined;
    private pendingDocumentation: Array<{
        method: string;
        path: string;
        requestConfig?: RequestConfig | undefined;
        responseConfig?: ResponseConfig | undefined;
        contentType?: 'json' | 'jsonapi' | 'html' | undefined;
        summary?: string;
        description?: string;
        tags?: string[];
        operationId?: string;
        deprecated?: boolean;
    }> = [];

    // 스키마 API 관련 인스턴스들 (개발 모드에서만 사용)
    // CrudRouteBuilder(CRUD 엔진)가 컨텍스트로 접근하므로 public.
    public schemaRegistry: CrudSchemaRegistry;
    public schemaAnalyzer: PrismaSchemaAnalyzer | null = null;

    // 데이터베이스별 초기화 상태 추적 (정적 변수)
    private static initializedDatabases: Set<string> = new Set();

    /**
     * `WITH()` 가 쌓아 둔, 아직 어떤 라우트에도 붙지 않은 미들웨어 큐.
     * 다음 라우트 등록 1건이 이 큐를 통째로 소비하고 비운다 — `WITH()` 의 새 의미론
     * ("다음 등록에만 적용") 의 저장소. 소비되지 않고 파일이 끝나면(`build()` 시점) 오류를
     * 던진다 — 조용히 사라지는 가드가 이 변경이 막으려는 실패 모드이기 때문이다.
     */
    private pendingWith: RequestHandler[] = [];

    /**
     * `withScope: 'route'` 로 생성했는지. true 면 "보호된 라우트 뒤의 보호 없는 라우트"
     * 검사(`assertNoUnguardedAfterWith`)를 끈다 — 라우트 단위 `WITH()` 를 의도했다는 명시.
     */
    private readonly withScopeRoute: boolean;

    /** 이 라우터에서 비어 있지 않은 `WITH()` 큐를 소비한 라우트 등록이 한 번이라도 있었는지. */
    private withGuardSeen = false;

    /**
     * 보호된(=`WITH()` 큐를 소비한) 라우트 등록 **뒤에** 빈 큐로 등록된 라우트의 라벨
     * (`METHOD path`). `build()` 에서 비어 있지 않으면 던진다(fail closed).
     */
    private unguardedAfterWith: string[] = [];

    /**
     * `CRUD()`/확장 메서드 실행 중의 중첩 깊이. 그 안에서 일어나는 내부 등록은 바깥 호출
     * 1건으로 이미 집계됐으므로 보호 여부 집계에서 제외한다.
     */
    private withRegistrationDepth = 0;

    /**
     * `pendingWith` 큐를 통째로 꺼내고 비운다. 모든 라우트 등록 메서드(동사 계열,
     * `*_SLUG`/`*_VALIDATED` 계열, `*_FILE`, `NOTFOUND`, `STATIC*`, `MIDDLE_PROXY_ROUTE*`,
     * 그리고 `CRUD()`/확장 등록 메서드)가 자신의 `router.<verb>()` 호출 직전에 이걸 불러
     * 반환값을 경로 다음 인자로 스프레드한다.
     *
     * 동시에 fail-closed 집계를 한다: 0.2.8 까지 `WITH()` 는 파일 전체에 걸렸으므로
     * `router.WITH('auth').GET(a).POST(b)` 같은 기존 파일은 업데이트 후 `b` 가 조용히
     * 보호를 잃는다. 그래서 보호된 등록 뒤에 빈 큐로 등록되는 라우트를 기록해 두고
     * `build()` 에서 거부한다.
     *
     * @param method 오류 메시지용 라벨의 메서드 부분(예: `GET`, `STATIC`, `CRUD`)
     * @param path   오류 메시지용 라벨의 경로 부분(등록/문서화에 쓰는 것과 같은 경로)
     */
    private consumeWith(method: string, path: string): RequestHandler[] {
        const queued = this.pendingWith;
        this.pendingWith = [];
        if (this.withRegistrationDepth === 0) {
            if (queued.length > 0) {
                this.withGuardSeen = true;
            } else if (this.withGuardSeen) {
                this.unguardedAfterWith.push(path ? `${method} ${path}` : method);
            }
        }
        return queued;
    }

    /**
     * `CRUD()`/확장 등록 메서드처럼 한 번의 호출이 내부적으로 여러 `router.<verb>()`
     * 호출로 펼쳐지는 경우를 위한 어댑터. `WITH()` 로 쌓인 큐를 먼저 비우고, 큐가
     * 비어 있지 않으면 `fn()` 실행 동안 `this.router`의 등록 메서드를 일시적으로
     * 감싸 그 안에서 이뤄지는 모든 등록에 큐 미들웨어를 경로 뒤·핸들러 앞에 끼워 넣는다.
     * `fn()` 종료(예외 포함) 시 원래 메서드로 복원한다.
     */
    private withQueueAppliedDuring<T>(label: string, fn: () => T): T {
        const queued = this.consumeWith(label, '');
        this.withRegistrationDepth++;
        try {
            return queued.length === 0 ? fn() : this.runWithQueueInjected(queued, label, fn);
        } finally {
            this.withRegistrationDepth--;
        }
    }

    /**
     * `fn()` 실행 동안 `this.router` 의 등록 메서드를 감싸 `queued` 를 모든 등록에 끼워 넣는다.
     * `router.route(path)` 는 감쌀 수 없는(반환된 Route 객체에 핸들러가 붙는) 등록 경로라
     * 큐가 조용히 빠지므로, 큐가 있는 동안에는 대신 던진다.
     */
    private runWithQueueInjected<T>(queued: RequestHandler[], label: string, fn: () => T): T {
        const router = this.router as unknown as Record<string, (...args: any[]) => any> & {
            route: (...args: any[]) => any;
        };
        const verbs = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'all', 'use'];
        const patched = [...verbs, 'route'];
        // 패치 전에 own property 였는지 기록 — 복원 시 prototype 메서드를 own 으로 굳히지 않는다.
        const hadOwn = new Map<string, ((...args: any[]) => any) | undefined>();
        for (const name of patched) {
            hadOwn.set(
                name,
                Object.prototype.hasOwnProperty.call(router, name) ? router[name] : undefined,
            );
        }
        const originalRoute = router.route.bind(router);
        // Express 의 router.<verb>(path, ...) 는 내부적으로 this.route(path) 를 부른다. 그 내부 호출은
        // 큐가 이미 끼워진 등록이므로 허용하고, fn() 이 직접 부르는 router.route() 만 거부한다.
        let insideVerb = 0;

        for (const verb of verbs) {
            const original = router[verb];
            if (typeof original !== 'function') continue;
            const bound = original.bind(router);
            router[verb] = (...args: any[]) => {
                const hasPath = typeof args[0] === 'string' || args[0] instanceof RegExp;
                insideVerb++;
                try {
                    if (hasPath) {
                        const [path, ...rest] = args;
                        return bound(path, ...queued, ...rest);
                    }
                    return bound(...queued, ...args);
                } finally {
                    insideVerb--;
                }
            };
        }
        router.route = (...args: any[]) => {
            if (insideVerb > 0) {
                return originalRoute(...args);
            }
            throw new Error(
                `[kusto] ${label}: router.route() 로 등록한 라우트에는 WITH() 큐를 붙일 수 없어 ` +
                    '보호가 조용히 빠집니다. WITH() 뒤에서는 router.<verb>(path, ...) 로 등록하세요.',
            );
        };

        try {
            return fn();
        } finally {
            for (const name of patched) {
                const own = hadOwn.get(name);
                if (own === undefined) {
                    delete router[name];
                } else {
                    router[name] = own;
                }
            }
        }
    }

    /**
     * 파일(라우터) 빌드 완료 시점에, 어떤 라우트에도 붙지 않은 `WITH()` 큐가 남아있으면
     * 던진다. 조용히 버려지는 가드를 build 타임 오류로 바꾼다 — 이게 이 마이그레이션의
     * 핵심 안전장치다: 마지막 줄이 소비되지 않은 `WITH('authX')` 라면, 그 의도는 라우트
     * 단위가 아니라 파일 전체였을 가능성이 높다 — `USE()` 또는 디렉터리 `middleware.ts`
     * 로 옮겨야 한다(`WITH()` 문서 주석 참고).
     */
    /**
     * `WITH()` 큐가 비어 있지 않은 동안 `USE()`/`MIDDLEWARE()`/`USE_HANDLER()` 를 부르면 던진다.
     * `WITH('auth').MIDDLEWARE(loadX).GET(h)` 는 `loadX` 가 라우터 수준(`router.use`)에 먼저
     * 등록되고 `auth` 는 GET 에 붙으므로, 요청 시 `loadX` 가 가드보다 **먼저** 돈다 — 순서가
     * 조용히 뒤집히는 대신 등록 시점에 실패시킨다(fail closed, build() 의 미소비 큐 검사와 같은 취지).
     * `CRUD()`/확장 등록은 큐를 먼저 비운 뒤(`withQueueAppliedDuring`) 내부 등록을 하므로 영향이 없다.
     */
    private assertNoPendingWithBefore(method: 'USE' | 'MIDDLEWARE' | 'USE_HANDLER'): void {
        if (this.pendingWith.length > 0) {
            throw new Error(
                `[kusto] WITH() 와 그 라우트 사이에 ${method}() 를 호출했습니다. ` +
                    `${method}() 는 라우터 수준에 즉시 등록되므로 WITH() 미들웨어보다 먼저 실행됩니다(가드 순서 역전). ` +
                    'USE()/MIDDLEWARE() 를 WITH() 앞에 두거나, 그 미들웨어를 WITH() 로 적용하세요.',
            );
        }
    }

    private assertNoPendingWith(): void {
        if (this.pendingWith.length > 0) {
            throw new Error(
                '[kusto] WITH() 가 큐에 쌓인 채 어떤 라우트에도 붙지 않고 라우터 빌드가 끝났습니다. ' +
                    'WITH() 는 이제 "다음 라우트 등록 1건"에만 적용됩니다 — 파일 전체에 걸고 싶다면 ' +
                    'USE() 또는 디렉터리 middleware.ts 를 쓰세요.',
            );
        }
    }

    /**
     * 보호된(`WITH()` 를 소비한) 라우트 등록 뒤에 보호 없는 라우트가 등록됐다면 던진다.
     * 0.2.8 까지의 파일 전체 의미론으로 쓰인 파일이 업데이트 후 조용히 열리는(fail-open)
     * 것을 막는 fail-closed 가드다. `new ExpressRouter({ withScope: 'route' })` 로 끈다.
     */
    private assertNoUnguardedAfterWith(): void {
        if (this.withScopeRoute || this.unguardedAfterWith.length === 0) {
            return;
        }
        throw new Error(
            `[kusto] WITH() 로 보호된 라우트 뒤에 WITH() 없는 라우트가 등록되었습니다: ` +
                `${this.unguardedAfterWith.join(', ')}. ` +
                'v0.2.9 부터 WITH() 는 바로 다음 라우트 등록 1건에만 적용됩니다(이전에는 파일 전체). ' +
                '파일 전체를 보호하려던 것이라면 USE()/MIDDLEWARE() 또는 디렉터리 middleware.ts 로 옮기세요. ' +
                "라우트 단위 적용이 의도라면 new ExpressRouter({ withScope: 'route' }) 로 명시하세요.",
        );
    }

    /**
     * @param options.tag 이 라우터(파일)의 모든 라우트에 적용할 기본 Swagger 그룹 태그.
     *                    개별 라우트가 tags 를 지정하면 그쪽이 우선한다.
     * @param options.description 위 태그의 설명(Swagger 그룹 헤더에 표시).
     * @param options.withScope `'route'` 면 `WITH()` 가 라우트 단위임을 알고 쓴다는 명시 —
     *                    보호된 라우트 뒤의 보호 없는 라우트를 `build()` 에서 거부하는 검사를 끈다.
     *                    그 외 값(미지정 포함)은 검사를 켠다.
     */
    constructor(options?: { tag?: string; description?: string; withScope?: 'route' }) {
        this.withScopeRoute = options?.withScope === 'route';
        this.defaultTag = options?.tag;
        if (options?.tag && options?.description) {
            DocumentationGenerator.registerTag(options.tag, options.description);
        }
        this.schemaRegistry = CrudSchemaRegistry.getInstance();
        // 비동기 초기화는 별도로 처리
        this.initializeSchemaAnalyzer().catch((error) => {
            log.Error('Failed to initialize schema analyzer:', error);
        });
    }

    /**
     * 스키마 분석기를 초기화합니다 (개발 모드에서만)
     * 각 데이터베이스별로 1번씩만 실행됩니다.
     */
    private async initializeSchemaAnalyzer(): Promise<void> {
        if (!this.schemaRegistry.isSchemaApiEnabled()) {
            return; // 개발 모드가 아니면 초기화하지 않음
        }

        try {
            // 사용 가능한 모든 데이터베이스를 확인
            const availableDatabases = prismaManager.getAvailableDatabases();

            if (availableDatabases.length === 0) {
                log.Warn('No available Prisma clients. Cannot initialize schema analyzer.');
                return;
            }

            // 각 데이터베이스별로 한 번씩만 초기화
            for (const databaseName of availableDatabases) {
                // 이미 초기화된 데이터베이스는 건너뛰기
                if (ExpressRouter.initializedDatabases.has(databaseName)) {
                    continue;
                }

                const prismaClient = await prismaManager.getClient(databaseName);
                if (prismaClient) {
                    // 각 데이터베이스별로 분석기 생성 (싱글톤이므로 중복 생성되지 않음)
                    const analyzer = PrismaSchemaAnalyzer.getInstance(prismaClient, databaseName);

                    // 모든 모델을 자동으로 등록
                    this.schemaRegistry.autoRegisterAllModels(analyzer, databaseName);

                    // Documentation 시스템에도 sync (NEW)
                    syncSchemasFromAnalyzer(analyzer, databaseName);

                    // 초기화 완료 표시
                    ExpressRouter.initializedDatabases.add(databaseName);
                }
            }

            // JsonApiError 는 DB 와 무관 — 루프 밖에서 한 번 (NEW)
            registerJsonApiErrorSchema();

            // 첫 번째 사용 가능한 데이터베이스를 기본 분석기로 설정
            // (위에서 length === 0 이면 반환했으므로 항상 정의됨 — 가드는 타입 좁히기용)
            const firstDatabase = availableDatabases[0];
            if (firstDatabase !== undefined) {
                const firstClient = await prismaManager.getClient(firstDatabase);
                if (firstClient && !this.schemaAnalyzer) {
                    this.schemaAnalyzer = PrismaSchemaAnalyzer.getInstance(
                        firstClient,
                        firstDatabase,
                    );
                }
            }
        } catch (error) {
            log.Warn(
                'Failed to initialize schema analyzer:',
                error instanceof Error ? error.message : String(error),
            );
        }
    }

    /**
     * MiddlewareHandlerFunction을 Express 호환 미들웨어로 래핑하는 헬퍼 메서드.
     * P1-10b: 중복 제거 — 로직은 단일 출처(middlewareHelpers.wrapMiddleware)에 위임한다.
     */
    // CrudRouteBuilder(CRUD 엔진)가 컨텍스트로 접근하므로 public.
    public wrapMiddleware(handler: MiddlewareHandlerFunction): RequestHandler {
        return wrapMiddleware(handler);
    }

    /**
     * `*_FILE` 메서드 공통: limits 를 해석해 multer 미들웨어를 만든다(여덟 곳의 복사를 막는 단일 출처).
     *
     * 정적 limits 는 multer 인스턴스를 한 번만 만든다. 함수형 limits 는 요청마다 인스턴스를 만들고,
     * 함수가 던지면 `next(error)` 로 넘겨 핸들러는 실행되지 않는다. 저장소(`storage`)와
     * `defParamCharset` 은 두 형태에서 동일하다. 레거시 `fileSize` 는 `limits.fileSize` 가 없을 때만 적용한다.
     */
    private fileUploadMiddleware(
        storage: multer.StorageEngine,
        options: FileUploadOptions | undefined,
        pick: (upload: multer.Multer) => RequestHandler,
    ): RequestHandler {
        const build = (limits: FileUploadLimits | undefined): RequestHandler => {
            const fileSize = limits?.fileSize ?? options?.fileSize;
            return pick(
                multer({
                    storage,
                    limits: fileSize === undefined ? limits : { ...limits, fileSize },
                    defParamCharset: MULTIPART_PARAM_CHARSET,
                }),
            );
        };
        const limitsOption = options?.limits;
        if (typeof limitsOption !== 'function') return build(limitsOption);
        return (req: Request, res: Response, next: NextFunction) => {
            let middleware: RequestHandler;
            try {
                middleware = build(limitsOption(req));
            } catch (error) {
                next(error);
                return;
            }
            middleware(req, res, next);
        };
    }

    /**
     * HandlerFunction을 Express 호환 핸들러로 래핑하는 헬퍼 메서드
     */
    // CrudRouteBuilder(CRUD 엔진)가 컨텍스트로 접근하므로 public.
    public wrapHandler(
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => any,
        serialize?: ResponseSerializer<any>,
    ): RequestHandler {
        return async (req: Request, res: Response, next: NextFunction) => {
            try {
                // Dependency injector에서 모든 injectable 모듈 가져오기
                const injected = DependencyInjector.getInstance().getInjectedModules();
                const result = await handler(req, res, injected, repositoryManager, prismaManager);
                // serialize 지정 시에만 반환값을 정제해 전송(미지정 시 기존 동작 유지).
                if (serialize && !res.headersSent && result !== undefined) {
                    res.json(await applyResponseSerializer(result, serialize, req));
                }
            } catch (error) {
                next(error);
            }
        };
    }

    /** 정확 경로 매칭용 미들웨어: 세그먼트 수가 slug 길이와 정확히 일치할 때만 통과. */
    private makeExactMatchMiddleware(slug: string[]): RequestHandler {
        return (req: Request, res: Response, next: NextFunction) => {
            const pathParts = req.path.split('/').filter(Boolean);
            if (pathParts.length === slug.length) {
                next();
            } else {
                next('route');
            }
        };
    }

    /**
     * 스택 트레이스를 이용하여 호출자의 파일 위치 정보를 추출하는 헬퍼 메서드
     * @returns 파일 경로와 라인 번호 정보가 포함된 객체
     */
    private getCallerSourceInfo(): { filePath: string; lineNumber?: number | undefined } {
        const stack = new Error().stack;
        let filePath = 'Unknown';
        let lineNumber: number | undefined;

        // 스택 추적에서 호출자 파일 경로 추출
        if (stack) {
            const stackLines = stack.split('\n');
            // 첫 번째 줄은 현재 함수, 두 번째 줄은 이 함수를 호출한 메서드, 세 번째 줄이 실제 사용자 코드의 호출자
            const callerLine = stackLines[3] || '';

            // Windows 경로(드라이브 문자 포함)와 일반 경로 모두 처리할 수 있는 정규식
            const fileMatch =
                callerLine.match(/\(([a-zA-Z]:\\[^:]+|\/?[^:]+):(\d+):(\d+)\)/) ||
                callerLine.match(/at\s+([a-zA-Z]:\\[^:]+|\/?[^:]+):(\d+):(\d+)/);

            // 두 캡처 그룹은 매치 시 항상 채워진다 — 가드는 타입 좁히기용.
            if (fileMatch && fileMatch[1] !== undefined && fileMatch[2] !== undefined) {
                filePath = fileMatch[1];
                lineNumber = parseInt(fileMatch[2], 10);
            }
        }

        return { filePath, lineNumber };
    }

    /**
     * Set the base path context for documentation
     */
    public setBasePath(path: string): ExpressRouter {
        this.basePath = path.endsWith('/') ? path.slice(0, -1) : path;

        // 지연된 문서들을 올바른 경로로 등록
        this.registerPendingDocumentation();

        return this;
    }

    /**
     * Register all pending documentation with correct base path
     */
    private registerPendingDocumentation(): void {
        for (const doc of this.pendingDocumentation) {
            const fullPath = this.getFullPath(doc.path);
            DocumentationGenerator.registerRoute({
                method: doc.method,
                path: fullPath,
                contentType: doc.contentType,
                ...(doc.summary !== undefined ? { summary: doc.summary } : {}),
                ...(doc.description !== undefined ? { description: doc.description } : {}),
                ...(doc.operationId !== undefined ? { operationId: doc.operationId } : {}),
                ...(doc.deprecated !== undefined ? { deprecated: doc.deprecated } : {}),
                ...(doc.tags !== undefined ? { tags: doc.tags } : {}),
                parameters: {
                    query: doc.requestConfig?.query,
                    params: doc.requestConfig?.params,
                    body: doc.requestConfig?.body,
                },
                responses: doc.responseConfig,
            });
        }
        // 등록 완료 후 임시 저장소 비우기
        this.pendingDocumentation = [];
    }

    /**
     * 라우트 문서 등록 일원화. basePath 설정 여부에 따라 즉시/지연 등록을 한 곳에서 처리하고,
     * 옵션의 doc 메타(summary/description/tags/operationId/deprecated)를 양쪽 경로 모두에 반영한다.
     * (이전엔 ~30개 메서드가 if(basePath)/else 블록을 복제했고, 지연 경로는 doc 메타를 흘렸다.)
     * tags 우선순위: 라우트 옵션 tags > 생성자 기본 태그 > (미지정 시 빌드 단계에서 경로 자동 파생).
     */
    private registerRouteDoc(
        method: string,
        localPath: string,
        base: {
            requestConfig?: RequestConfig;
            responseConfig?: ResponseConfig;
            contentType?: 'json' | 'jsonapi';
            defaultSummary?: string;
        },
        options?: RouteDocOptions,
    ): void {
        const summary = options?.summary ?? base.defaultSummary;
        const tags = options?.tags ?? (this.defaultTag ? [this.defaultTag] : undefined);
        const doc = {
            ...(summary !== undefined ? { summary } : {}),
            ...(options?.description !== undefined ? { description: options.description } : {}),
            ...(options?.operationId !== undefined ? { operationId: options.operationId } : {}),
            ...(options?.deprecated !== undefined ? { deprecated: options.deprecated } : {}),
            ...(tags !== undefined ? { tags } : {}),
        };

        if (this.basePath) {
            DocumentationGenerator.registerRoute({
                method,
                path: this.getFullPath(localPath),
                ...(base.contentType !== undefined ? { contentType: base.contentType } : {}),
                ...doc,
                parameters: {
                    query: base.requestConfig?.query,
                    params: base.requestConfig?.params,
                    body: base.requestConfig?.body,
                },
                responses: base.responseConfig,
            });
        } else {
            this.pendingDocumentation.push({
                method,
                path: localPath,
                requestConfig: base.requestConfig,
                responseConfig: base.responseConfig,
                contentType: base.contentType,
                ...doc,
            });
        }
    }

    /**
     * Get the full path by combining base path with local path
     */
    private getFullPath(localPath: string): string {
        if (!this.basePath) return localPath;
        if (localPath === '/') return this.basePath || '/';
        const fullPath = `${this.basePath}${localPath}`;
        return fullPath;
    }

    /**
     * # convertSlugsToPath - 슬러그를 경로로 변환하는 헬퍼
     * 슬러그 배열을 Express 경로 형식으로 변환
     * 슬러그 `'*'` 는 Express 5(path-to-regexp v8) 의 이름 있는 와일드카드 `/*wildcard` 가 된다 —
     * 한 개 이상의 세그먼트에 매치하고 `req.params.wildcard` 는 `string[]` 이다. (v8 은 이름 없는
     * `*` 를 거부한다.)
     * @param slugs - 슬러그 배열
     * @returns 변환된 경로 문자열
     */
    private convertSlugsToPath(slugs: string[]): string {
        const pathSegments = slugs.map((slug) => (slug === '*' ? SLUG_WILDCARD_PATH : `/:${slug}`));
        const path = pathSegments.join('');
        return path;
    }

    /**
     * `*_SLUG_VALIDATED_EXACT` 계열의 RegExp 경로. Express 5 도 RegExp 경로는 그대로 받는다.
     * `:name` → 한 세그먼트 캡처, `/*wildcard` → 한 개 이상의 세그먼트 캡처. 캡처는 이름이 없어
     * `req.params[0]`, `req.params[1]`, … 로 읽힌다(Express 4 와 같다).
     */
    private toExactRegExp(exactPath: string): RegExp {
        const source = exactPath.replace(/\/\*\w+/g, '/(.+)').replace(/:\w+/g, '([^/]+)');
        return new RegExp(`^${source}$`);
    }

    /**
     * `*_SLUG`/`*_SLUG_VALIDATED` 계열은 경로를 슬러그 세그먼트로부터 만든다. `options.path`
     * 가 동시에 주어지면 어느 쪽 경로가 등록되었는지 호출부가 알 수 없는 채로 조용히 하나가
     * 이기는 상황(그리고 잘못 짐작하면 그 라우트는 그냥 404)이 되므로, 등록 시점에 즉시 던진다.
     */
    private assertNoPathSlugConflict(options: { path?: string } | undefined): void {
        if (options?.path !== undefined) {
            throw new Error(
                "'*_SLUG' 계열 메서드는 'options.path' 를 받지 않습니다 (경로는 슬러그 배열로부터 만들어집니다). 명시적 경로가 필요하면 슬러그가 없는 동사 메서드(예: GET/GET_VALIDATED)의 options.path 를 쓰세요.",
            );
        }
    }

    /**
     * # GET
     * @param handler
     * @param options
     * @returns
     */
    public GET<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public GET(
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public GET(handler: any, options?: any): ExpressRouter {
        const path: string = (options as { path?: string } | undefined)?.path ?? '/';
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.router.get(
            path,
            ...this.consumeWith('GET', path),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'GET',
            path,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this; // 메소드 체인을 위해 인스턴스 반환
    }

    /**
     * # HEAD
     *
     * Express answers HEAD with the matching GET handler automatically, so most routes
     * never need this. Register HEAD explicitly when the response must differ from
     * "GET minus the body" — typically to keep a probe from revealing something the GET
     * path would reveal, such as which of several registered routes matched.
     *
     * A HEAD response carries no body: return nothing and set the status yourself. The
     * `serialize` option is therefore not offered here.
     *
     * **Register HEAD before the GET for the same path.** Express routes are matched in
     * registration order and a GET route also accepts HEAD when it has no HEAD handler of
     * its own, so a GET registered first answers the HEAD request and this handler never runs.
     *
     * @param handler
     * @param options
     * @returns
     */
    public HEAD(handler: HandlerFunction, options?: RouteDocOptions): ExpressRouter {
        const path: string = (options as { path?: string } | undefined)?.path ?? '/';
        this.router.head(path, ...this.consumeWith('HEAD', path), this.wrapHandler(handler));

        this.registerRouteDoc('HEAD', path, { responseConfig: { 200: {} } }, options);

        return this; // 메소드 체인을 위해 인스턴스 반환
    }

    /**
     * # GET_SLUG
     * @param slug
     * @param handler
     * @param options
     * @returns
     * @description
     * - 라우터로 선언된 slug 직접 주워 받아야 합니다
     * @example
     * ```typescript
     * router.GET_SLUG(["slug1", "slug2"],(req, res) => {
     *     res.send(`${req.params.slug1}`);
     * });
     * ```
     */
    public GET_SLUG<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        slug: string[],
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public GET_SLUG(
        slug: string[],
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public GET_SLUG(slug: string[], handler: any, options?: any): ExpressRouter {
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);
        this.router.get(
            slugPath,
            ...this.consumeWith('GET', slugPath),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'GET',
            slugPath,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this; // 메소드 체이닝을 위해 인스턴스 반환
    }

    /**
     * # POST
     * @param handler
     * @param options
     * @returns
     */
    public POST<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public POST(
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public POST(handler: any, options?: any): ExpressRouter {
        const path: string = (options as { path?: string } | undefined)?.path ?? '/';
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.router.post(
            path,
            ...this.consumeWith('POST', path),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'POST',
            path,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this; // 메소드 체이닝을 위해 인스턴스 반환
    }

    /**
     * # POST_SLUG
     * @param slug
     * @param handler
     * @param options
     * @returns
     * @description
     * - 라우터로 선언된 slug 직접 주워 받아야 합니다
     */
    public POST_SLUG<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        slug: string[],
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public POST_SLUG(
        slug: string[],
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public POST_SLUG(slug: string[], handler: any, options?: any): ExpressRouter {
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);
        this.router.post(
            slugPath,
            ...this.consumeWith('POST', slugPath),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'POST',
            slugPath,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this; // 메소드 체이닝을 위해 인스턴스 반환
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public POST_SINGLE_FILE(
        multerStorageEngine: multer.StorageEngine,
        keyName: string,
        handler: HandlerFunction,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.single(keyName),
        );
        this.router.post(
            '/',
            ...this.consumeWith('POST', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'POST',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `File upload: ${keyName}`,
            },
            options,
        );

        return this;
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public POST_ARRAY_FILE(
        multerStorageEngine: multer.StorageEngine,
        keyName: string,
        handler: HandlerFunction,
        maxFileCount?: number,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.array(keyName, maxFileCount),
        );
        this.router.post(
            '/',
            ...this.consumeWith('POST', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'POST',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `Multiple file upload: ${keyName}${maxFileCount ? ` (max: ${maxFileCount})` : ''}`,
            },
            options,
        );

        return this;
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public POST_FIELD_FILE(
        multerStorageEngine: multer.StorageEngine,
        fields: readonly multer.Field[],
        handler: HandlerFunction,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.fields(fields),
        );
        this.router.post(
            '/',
            ...this.consumeWith('POST', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'POST',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `Multiple fields file upload`,
            },
            options,
        );

        return this;
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public POST_ANY_FILE(
        multerStorageEngine: multer.StorageEngine,
        handler: HandlerFunction,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.any(),
        );
        this.router.post(
            '/',
            ...this.consumeWith('POST', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'POST',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `Any file upload`,
            },
            options,
        );

        return this;
    }

    /**
     * # PUT
     * @param handler
     * @param options
     * @returns
     */
    public PUT<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PUT(
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public PUT(handler: any, options?: any): ExpressRouter {
        const path: string = (options as { path?: string } | undefined)?.path ?? '/';
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.router.put(
            path,
            ...this.consumeWith('PUT', path),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'PUT',
            path,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this;
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public PUT_SINGLE_FILE(
        multerStorageEngine: multer.StorageEngine,
        keyName: string,
        handler: HandlerFunction,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.single(keyName),
        );
        this.router.put(
            '/',
            ...this.consumeWith('PUT', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'PUT',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `File upload: ${keyName}`,
            },
            options,
        );

        return this;
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public PUT_ARRAY_FILE(
        multerStorageEngine: multer.StorageEngine,
        keyName: string,
        handler: HandlerFunction,
        maxFileCount?: number,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.array(keyName, maxFileCount),
        );
        this.router.put(
            '/',
            ...this.consumeWith('PUT', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'PUT',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `Multiple file upload: ${keyName}${maxFileCount ? ` (max: ${maxFileCount})` : ''}`,
            },
            options,
        );

        return this;
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public PUT_FIELD_FILE(
        multerStorageEngine: multer.StorageEngine,
        fields: readonly multer.Field[],
        handler: HandlerFunction,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.fields(fields),
        );
        this.router.put(
            '/',
            ...this.consumeWith('PUT', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'PUT',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `Multiple fields file upload`,
            },
            options,
        );

        return this;
    }

    /**
     * ```
     * - multer 라이브러리
     * 파일 업로드를 위한 라우터 기능
     * ```
     * @param multerStorageEngine
     * @param keyName
     * @param handler
     * @param options
     * @returns
     */
    public PUT_ANY_FILE(
        multerStorageEngine: multer.StorageEngine,
        handler: HandlerFunction,
        options?: FileUploadOptions & RouteDocOptions,
    ): ExpressRouter {
        const accpetFileType = this.fileUploadMiddleware(multerStorageEngine, options, (upload) =>
            upload.any(),
        );
        this.router.put(
            '/',
            ...this.consumeWith('PUT', '/'),
            accpetFileType,
            this.wrapHandler(handler),
        );

        this.registerRouteDoc(
            'PUT',
            '/',
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
                defaultSummary: `Any file upload`,
            },
            options,
        );

        return this;
    }

    /**
     * # PUT_SLUG
     * @param slug
     * @param handler
     * @param options
     * @returns
     * @description
     * - 라우터로 선언된 slug 직접 주워 받아야 합니다
     */
    public PUT_SLUG<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        slug: string[],
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PUT_SLUG(
        slug: string[],
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public PUT_SLUG(slug: string[], handler: any, options?: any): ExpressRouter {
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);
        this.router.put(
            slugPath,
            ...this.consumeWith('PUT', slugPath),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'PUT',
            slugPath,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this;
    }

    /**
     * # DELETE
     * @param handler
     * @param options
     * @returns
     * - http delete 요청을 처리하는 메서드입니다.
     */
    public DELETE<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE(
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE(handler: any, options?: any): ExpressRouter {
        const path: string = (options as { path?: string } | undefined)?.path ?? '/';
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.router.delete(
            path,
            ...this.consumeWith('DELETE', path),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'DELETE',
            path,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this;
    }

    /**
     * # DELETE_SLUG
     * @param slug
     * @param handler
     * @param options
     * @returns
     * @description
     * - 라우터로 선언된 slug 직접 주워 받아야 합니다
     */
    public DELETE_SLUG<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        slug: string[],
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE_SLUG(
        slug: string[],
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE_SLUG(slug: string[], handler: any, options?: any): ExpressRouter {
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);
        this.router.delete(
            slugPath,
            ...this.consumeWith('DELETE', slugPath),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'DELETE',
            slugPath,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this;
    }

    /**
     * # PATCH
     * @param handler
     * @param options
     * @returns
     */
    public PATCH<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH(
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH(handler: any, options?: any): ExpressRouter {
        const path: string = (options as { path?: string } | undefined)?.path ?? '/';
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.router.patch(
            path,
            ...this.consumeWith('PATCH', path),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'PATCH',
            path,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this;
    }

    /**
     * # PATCH_SLUG
     * @param slug
     * @param handler
     * @param options
     * @returns
     * @description
     * - 라우터로 선언된 slug 직접 주워 받아야 합니다
     */
    public PATCH_SLUG<R, const Sz extends ResponseSerializer<Awaited<R>>>(
        slug: string[],
        handler: (
            req: Request,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH_SLUG(
        slug: string[],
        handler: HandlerFunction,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH_SLUG(slug: string[], handler: any, options?: any): ExpressRouter {
        const serialize = (options as { serialize?: ResponseSerializer<any> } | undefined)
            ?.serialize;
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);
        this.router.patch(
            slugPath,
            ...this.consumeWith('PATCH', slugPath),
            this.wrapHandler(handler, serialize),
        );

        this.registerRouteDoc(
            'PATCH',
            slugPath,
            {
                responseConfig: { 200: { data: { type: 'object', required: false } } },
            },
            options,
        );

        return this;
    }

    /**
     * # NOTFOUND
     * 이 라우터 마운트 아래의 모든 메서드·경로(마운트 루트 포함)를 잡는 catch-all.
     * 경로는 `NOTFOUND_PATH`(`/{*notFound}`) — Express 5 는 `'*'` 문자열 경로를 거부한다.
     * @param handler
     * @param options
     * @returns
     */
    public NOTFOUND(handler: HandlerFunction, _options?: object): ExpressRouter {
        this.router.all(
            NOTFOUND_PATH,
            ...this.consumeWith('NOTFOUND', NOTFOUND_PATH),
            this.wrapHandler(handler),
        );
        return this;
    }

    /**
     * 미들웨어를 적용하는 메서드
     * @param middleware 미들웨어 함수 또는 미들웨어 함수의 배열
     * @returns ExpressRouter 인스턴스
     */
    public USE(middleware: RequestHandler | RequestHandler[]): ExpressRouter {
        this.assertNoPendingWithBefore('USE');
        if (Array.isArray(middleware)) {
            middleware.forEach((mw) => this.router.use(mw));
        } else {
            this.router.use(middleware);
        }
        return this; // 메소드 체인을 위해 인스턴스 반환
    }

    /**
     * HandlerFunction 타입의 미들웨어를 적용하는 메서드
     * @param middleware HandlerFunction 타입의 미들웨어 함수 또는 배열
     * @returns ExpressRouter 인스턴스
     * @deprecated 보통의 경우 `MIDDLEWARE` 또는 `USE` 를 사용한다. 이 메서드는 거의 쓸 일이 없다 (미들웨어에서는 next 함수가 없으므로 다음으로 넘어가지 못한다).
     */
    public USE_HANDLER(middleware: HandlerFunction | HandlerFunction[]): ExpressRouter {
        this.assertNoPendingWithBefore('USE_HANDLER');
        if (Array.isArray(middleware)) {
            middleware.forEach((mw) => this.router.use(this.wrapHandler(mw)));
        } else {
            this.router.use(this.wrapHandler(middleware));
        }
        return this; // 메소드 체인을 위해 인스턴스 반환
    }

    /**
     * MiddlewareHandlerFunction 타입의 미들웨어를 적용하는 메서드
     * @param middleware MiddlewareHandlerFunction 타입의 미들웨어 함수 또는 배열
     * @returns ExpressRouter 인스턴스
     *
     * @example
     * ```typescript
     * // 일반 함수 (호이스트 지원)
     * router.MIDDLEWARE(function(req, res, next, injected, repo, db) {
     *     // 미들웨어 로직
     * });
     *
     * // 화살표 함수 (호이스트 미지원)
     * router.MIDDLEWARE((req, res, next, injected, repo, db) => {
     *     // 미들웨어 로직
     * } as MiddlewareHandlerFunction);
     *
     * // 배열로 여러 개의 미들웨어를 적용할 수도 있습니다. 이 경우는 화살표 함수든 호이스트든 지원합니다.
     * router.MIDDLEWARE([
     *  (req, res, next, injected, repo, db) => {
     *
     *  }
     * ])
     *
     *
     * ```
     */
    public MIDDLEWARE(middleware: MiddlewareHandlerFunction): ExpressRouter;
    public MIDDLEWARE(middleware: MiddlewareHandlerFunction[]): ExpressRouter;
    public MIDDLEWARE(
        middleware: MiddlewareHandlerFunction | MiddlewareHandlerFunction[],
    ): ExpressRouter {
        this.assertNoPendingWithBefore('MIDDLEWARE');
        if (Array.isArray(middleware)) {
            middleware.forEach((mw) => this.router.use(this.wrapMiddleware(mw)));
        } else {
            this.router.use(this.wrapMiddleware(middleware));
        }
        return this; // 메소드 체인을 위해 인스턴스 반환
    }

    /**
     * Injectable 미들웨어를 큐에 쌓는 메서드. **경로 단위**로 적용된다 — 이 호출 다음에
     * 오는 라우트 등록 1건(동사 계열 / `*_SLUG` / `*_VALIDATED` / `*_SLUG_VALIDATED` /
     * `NOTFOUND` / `STATIC_SLUG` / `MIDDLE_PROXY_ROUTE*` / 확장 등록 메서드, 예: `GET_REACT`)
     * 이 그 라우트에만 붙이고 큐를 비운다. 두 번 연달아 `WITH()` 를 부르면 둘 다 같은 다음
     * 라우트에 붙는다(등록 순서 보존). 큐가 소비되지 않은 채(=뒤에 등록이 하나도 없이)
     * 라우터가 `build()` 되면 오류를 던진다 — 조용히 사라지는 가드를 build 타임 실패로
     * 바꾸기 위해서다.
     *
     * 파일 전체(여러 라우트)에 걸고 싶다면 `WITH()` 를 쓰지 말고 `USE()` 나 디렉터리
     * `middleware.ts` 를 쓴다 — 그게 "파일 전체" 의미의 정식 자리다.
     *
     * 사용 예시:
     * - 파라미터 없이: router.WITH('authNoLoginOnly').GET(handler)
     * - 파라미터와 함께: router.WITH('rateLimiterDefault', { repositoryName: 'test', maxRequests: 10, windowMs: 60000 }).POST(handler)
     *
     * @param middlewareName 미들웨어 이름
     * @param params 미들웨어에 전달할 파라미터 (미들웨어에 따라 자동 결정)
     * @returns ExpressRouter 인스턴스
     */

    public WITH<T extends MiddlewareName>(middlewareName: T): ExpressRouter;

    public WITH<T extends MiddlewareName>(
        middlewareName: T,
        ...args: T extends keyof typeof MIDDLEWARE_PARAM_MAPPING
            ? [params: MiddlewareParams[(typeof MIDDLEWARE_PARAM_MAPPING)[T]]]
            : [params?: never]
    ): ExpressRouter;

    public WITH<T extends MiddlewareName>(
        middlewareName: T,
        params?: T extends keyof typeof MIDDLEWARE_PARAM_MAPPING
            ? MiddlewareParams[(typeof MIDDLEWARE_PARAM_MAPPING)[T]]
            : never,
    ): ExpressRouter {
        try {
            const injector = DependencyInjector.getInstance();
            const middlewareInstance = injector.getMiddleware(middlewareName);

            if (!middlewareInstance) {
                throw new Error(`Middleware '${middlewareName}' not found in dependency injector`);
            }

            // 미들웨어 이름을 파라미터 키로 변환하는 헬퍼 함수 (정적 매핑 적용)
            const getParameterKey = (middlewareName: string): string => {
                // 정적 매핑에서 파라미터 키 조회
                return (
                    MIDDLEWARE_PARAM_MAPPING[
                        middlewareName as keyof typeof MIDDLEWARE_PARAM_MAPPING
                    ] || middlewareName
                );
            };

            // 미들웨어 인스턴스의 모든 메서드를 Express 미들웨어로 변환하여 적용
            if (typeof middlewareInstance === 'object' && middlewareInstance !== null) {
                // 미들웨어 객체의 메서드들을 순회하고 Express 미들웨어로 래핑
                Object.keys(middlewareInstance).forEach((methodName) => {
                    const method = (middlewareInstance as any)[methodName];
                    if (typeof method === 'function') {
                        // 각 메서드를 미들웨어로 래핑하여 라우터에 적용
                        // 명시적 마커(injectedMiddleware)가 우선, 없으면 arity 휴리스틱 fallback (P2-13)
                        if ((method as any).__kustoInjected === true || method.length >= 6) {
                            // MiddlewareHandlerFunction 타입으로 판단되면 wrapMiddleware 적용
                            // WITH() 는 이제 즉시 적용하지 않고 큐에 쌓는다 — 다음 라우트 등록 1건이 소비한다.
                            this.pendingWith.push(this.wrapMiddleware(method));
                        } else {
                            // 일반 Express 미들웨어
                            this.pendingWith.push(
                                (req: Request, res: Response, next: NextFunction) => {
                                    try {
                                        // Kusto 매니저를 Request 객체에 설정
                                        req.kusto = kustoManager;

                                        // 파라미터가 있다면 req 객체에 추가
                                        if (params) {
                                            const parameterKey = getParameterKey(middlewareName);
                                            (req as any).with = {
                                                ...(req as any).with,
                                                [parameterKey]: params,
                                            };
                                        }
                                        forwardRejection(method(req, res, next), next);
                                    } catch (error) {
                                        next(error);
                                    }
                                },
                            );
                        }
                    }
                });
            } else if (typeof middlewareInstance === 'function') {
                // 미들웨어가 직접 함수인 경우
                // 명시적 마커(injectedMiddleware)가 우선, 없으면 arity 휴리스틱 fallback (P2-13)
                if (
                    (middlewareInstance as any).__kustoInjected === true ||
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
                    (middlewareInstance as Function).length >= 6
                ) {
                    // MiddlewareHandlerFunction 타입으로 판단되면 wrapMiddleware 적용
                    // WITH() 는 이제 즉시 적용하지 않고 큐에 쌓는다 — 다음 라우트 등록 1건이 소비한다.
                    this.pendingWith.push(
                        this.wrapMiddleware(middlewareInstance as MiddlewareHandlerFunction),
                    );
                } else {
                    // 일반 Express 미들웨어
                    this.pendingWith.push((req: Request, res: Response, next: NextFunction) => {
                        try {
                            // Kusto 매니저를 Request 객체에 설정
                            req.kusto = kustoManager;

                            // 파라미터가 있다면 req 객체에 추가
                            if (params) {
                                const parameterKey = getParameterKey(middlewareName);
                                (req as any).with = {
                                    ...(req as any).with,
                                    [parameterKey]: params,
                                };
                            }
                            forwardRejection((middlewareInstance as any)(req, res, next), next);
                        } catch (error) {
                            next(error);
                        }
                    });
                }
            }

            return this;
        } catch (error) {
            log.Error(`Error applying middleware '${middlewareName}':`, error);
            throw error;
        }
    }

    /**
     * # MIDDLE_PROXY_ROUTE
     * @param options - 자체 프록시 옵션(`ProxyOptions`: target, changeOrigin, pathRewrite, headers, secure, timeout, onProxyReq/onProxyRes/onError)
     * @description
     * - Express 라우터에 등록할 미들웨어를 추가합니다
     */
    public MIDDLE_PROXY_ROUTE(options: ProxyOptions) {
        this.router.use(
            '/',
            ...this.consumeWith('MIDDLE_PROXY_ROUTE', '/'),
            createProxyMiddleware(options),
        );
    }

    /**
     * # MIDDLE_PROXY_ROUTE_SLUG
     * @param slug - 슬러그 배열
     * @param options - 자체 프록시 옵션(`ProxyOptions`: target, changeOrigin, pathRewrite, headers, secure, timeout, onProxyReq/onProxyRes/onError)
     * @description
     * - Express 라우터에 등록할 미들웨어를 추가합니다
     */
    public MIDDLE_PROXY_ROUTE_SLUG(slug: string[], options: ProxyOptions) {
        this.router.use(
            this.convertSlugsToPath(slug),
            ...this.consumeWith('MIDDLE_PROXY_ROUTE', this.convertSlugsToPath(slug)),
            createProxyMiddleware(options),
        );
    }

    /**
     * # STATIC
     * @param staticPath - 정적 파일을 서비스할 물리적 경로
     * @param options - express.static 옵션
     * @description
     * - Express의 정적 파일 서비스 미들웨어를 라우트 루트(/)에 추가합니다
     */
    public STATIC(staticPath: string, options?: any): ExpressRouter {
        this.router.use('/', ...this.consumeWith('STATIC', '/'), static_(staticPath, options));
        return this;
    }

    /**
     * # STATIC_SLUG
     * @param slug - 슬러그 배열 (URL 경로)
     * @param staticPath - 정적 파일을 서비스할 물리적 경로
     * @param options - express.static 옵션
     * @description
     * - Express의 정적 파일 서비스 미들웨어를 지정 경로에 추가합니다
     */
    public STATIC_SLUG(slug: string[], staticPath: string, options?: any): ExpressRouter {
        const slugPath = this.convertSlugsToPath(slug);
        this.router.use(
            slugPath,
            ...this.consumeWith('STATIC', slugPath),
            static_(staticPath, options),
        );
        return this;
    }

    /**
     * # GET_VALIDATED
     * 검증된 GET 요청 처리
     * @param requestConfig 요청 검증 설정
     * @param responseConfig 응답 검증 설정
     * @param handler 핸들러 함수
     * @returns ExpressRouter
     */

    /**
     * # GET_VALIDATED
     * 검증된 GET 요청 처리
     */
    public GET_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public GET_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public GET_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 현재 위치 정보를 얻기 위해 Error 스택 추적
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );
        const path = options?.path ?? '/';
        this.router.get(path, ...this.consumeWith('GET', path), ...middlewares);

        this.registerRouteDoc(
            'GET',
            path,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        return this;
    }

    /**
     * # GET_SLUG_VALIDATED
     * 검증된 GET 슬러그 요청 처리
     * @param exact true이면 하위 경로 매칭 방지 (기본값 false)
     */
    public GET_SLUG_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { exact?: boolean; serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public GET_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean } & RouteDocOptions,
    ): ExpressRouter;
    public GET_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean; serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);

        this.registerRouteDoc(
            'GET',
            slugPath,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        if (options?.exact) {
            // 정확한 매칭: 하위 경로에 영향을 주지 않음
            this.router.get(
                slugPath,
                this.makeExactMatchMiddleware(slug),
                ...this.consumeWith('GET', slugPath),
                ...middlewares,
            );
        } else {
            // 기본 동작: 하위 경로도 매칭
            this.router.get(slugPath, ...this.consumeWith('GET', slugPath), ...middlewares);
        }

        return this;
    }

    /**
     * # POST_VALIDATED
     * 검증된 POST 요청 처리
     */
    public POST_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public POST_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public POST_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );
        const path = options?.path ?? '/';
        this.router.post(path, ...this.consumeWith('POST', path), ...middlewares);

        this.registerRouteDoc(
            'POST',
            path,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        return this;
    }

    /**
     * # POST_SLUG_VALIDATED
     * 검증된 POST 슬러그 요청 처리
     * @param exact true이면 하위 경로 매칭 방지 (기본값 false)
     */
    public POST_SLUG_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { exact?: boolean; serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public POST_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean } & RouteDocOptions,
    ): ExpressRouter;
    public POST_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean; serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );

        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);

        this.registerRouteDoc(
            'POST',
            slugPath,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        if (options?.exact) {
            this.router.post(
                slugPath,
                this.makeExactMatchMiddleware(slug),
                ...this.consumeWith('POST', slugPath),
                ...middlewares,
            );
        } else {
            this.router.post(slugPath, ...this.consumeWith('POST', slugPath), ...middlewares);
        }

        return this;
    }

    /**
     * # PUT_VALIDATED
     * 검증된 PUT 요청 처리
     */
    public PUT_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PUT_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public PUT_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );

        const path = options?.path ?? '/';
        this.router.put(path, ...this.consumeWith('PUT', path), ...middlewares);

        this.registerRouteDoc(
            'PUT',
            path,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        return this;
    }

    /**
     * # DELETE_VALIDATED
     * 검증된 DELETE 요청 처리
     */
    public DELETE_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );
        const path = options?.path ?? '/';
        this.router.delete(path, ...this.consumeWith('DELETE', path), ...middlewares);

        this.registerRouteDoc(
            'DELETE',
            path,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        return this;
    }

    /**
     * # PATCH_VALIDATED
     * 검증된 PATCH 요청 처리
     */
    public PATCH_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: never } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH_VALIDATED<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );

        const path = options?.path ?? '/';
        this.router.patch(path, ...this.consumeWith('PATCH', path), ...middlewares);

        this.registerRouteDoc(
            'PATCH',
            path,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        return this;
    }

    /**
     * # PATCH_SLUG_VALIDATED
     * 검증된 PATCH 슬러그 요청 처리
     * @param exact true이면 하위 경로 매칭 방지 (기본값 false)
     */
    public PATCH_SLUG_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { exact?: boolean; serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean } & RouteDocOptions,
    ): ExpressRouter;
    public PATCH_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean; serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);

        this.registerRouteDoc(
            'PATCH',
            slugPath,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        if (options?.exact) {
            // 정확한 매칭: 하위 경로에 영향을 주지 않음
            this.router.patch(
                slugPath,
                this.makeExactMatchMiddleware(slug),
                ...this.consumeWith('PATCH', slugPath),
                ...middlewares,
            );
        } else {
            // 기본 동작: 하위 경로도 매칭
            this.router.patch(slugPath, ...this.consumeWith('PATCH', slugPath), ...middlewares);
        }

        return this;
    }

    /**
     * # PATCH_SLUG_VALIDATED_EXACT
     * 검증된 PATCH 슬러그 요청 처리 (정확한 경로 매칭)
     */
    public PATCH_SLUG_VALIDATED_EXACT<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
    ): ExpressRouter {
        const middlewares = CustomRequestHandler.createHandler(
            { request: requestConfig, response: responseConfig },
            handler,
        );

        const exactPath = this.convertSlugsToPath(slug);
        this.router.patch(
            this.toExactRegExp(exactPath),
            ...this.consumeWith('PATCH', exactPath),
            ...middlewares,
        );

        this.registerRouteDoc('PATCH', exactPath, {
            requestConfig,
            responseConfig,
        });

        return this;
    }

    /**
     * # GET_WITH_VALIDATION
     * 요청 검증만 있는 GET
     */
    public GET_WITH_VALIDATION<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        handler: ValidatedHandlerFunction<TConfig>,
    ): ExpressRouter {
        const middlewares = CustomRequestHandler.withValidation(requestConfig, handler);

        this.router.get('/', ...this.consumeWith('GET', '/'), ...middlewares);

        this.registerRouteDoc('GET', '/', {
            requestConfig,
            responseConfig: { 200: { data: { type: 'object', required: false } } },
        });

        return this;
    }

    /**
     * # POST_WITH_VALIDATION
     * 요청 검증만 있는 POST
     */
    public POST_WITH_VALIDATION<TConfig extends RequestConfig>(
        requestConfig: TConfig,
        handler: ValidatedHandlerFunction<TConfig>,
    ): ExpressRouter {
        const middlewares = CustomRequestHandler.withValidation(requestConfig, handler);
        this.router.post('/', ...this.consumeWith('POST', '/'), ...middlewares);

        this.registerRouteDoc('POST', '/', {
            requestConfig,
            responseConfig: { 200: { data: { type: 'object', required: false } } },
        });

        return this;
    }

    /**
     * # GET_SLUG_VALIDATED_EXACT
     * 검증된 GET 슬러그 요청 처리 (정확한 경로 매칭)
     * 하위 라우터에 영향을 주지 않음
     */
    public GET_SLUG_VALIDATED_EXACT<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
    ): ExpressRouter {
        const middlewares = CustomRequestHandler.createHandler(
            { request: requestConfig, response: responseConfig },
            handler,
        );

        // 정확한 경로 매칭을 위해 '$' 앵커 사용하는 대신 정규식 패턴으로 처리
        const exactPath = this.convertSlugsToPath(slug);
        this.router.get(
            this.toExactRegExp(exactPath),
            ...this.consumeWith('GET', exactPath),
            ...middlewares,
        );

        this.registerRouteDoc('GET', exactPath, {
            requestConfig,
            responseConfig,
        });

        return this;
    }

    /**
     * # POST_SLUG_VALIDATED_EXACT
     * 검증된 POST 슬러그 요청 처리 (정확한 경로 매칭만)
     */
    public POST_SLUG_VALIDATED_EXACT<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
    ): ExpressRouter {
        const middlewares = CustomRequestHandler.createHandler(
            { request: requestConfig, response: responseConfig },
            handler,
        );

        const exactPath = this.convertSlugsToPath(slug);

        this.router.post(
            this.toExactRegExp(exactPath),
            ...this.consumeWith('POST', exactPath),
            ...middlewares,
        );

        this.registerRouteDoc('POST', exactPath, {
            requestConfig,
            responseConfig,
        });

        return this;
    }

    /**
     * # PUT_SLUG_VALIDATED
     * 검증된 PUT 슬러그 요청 처리
     * @param exact true이면 하위 경로 매칭 방지 (기본값 false)
     */
    public PUT_SLUG_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { exact?: boolean; serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public PUT_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean } & RouteDocOptions,
    ): ExpressRouter;
    public PUT_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean; serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);

        this.registerRouteDoc(
            'PUT',
            slugPath,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        if (options?.exact) {
            // 정확한 매칭: 하위 경로에 영향을 주지 않음
            this.router.put(
                slugPath,
                this.makeExactMatchMiddleware(slug),
                ...this.consumeWith('PUT', slugPath),
                ...middlewares,
            );
        } else {
            // 기본 동작: 하위 경로도 매칭
            this.router.put(slugPath, ...this.consumeWith('PUT', slugPath), ...middlewares);
        }

        return this;
    }

    /**
     * # PUT_SLUG_VALIDATED_EXACT
     * 검증된 PUT 슬러그 요청 처리 (정확한 경로 매칭)
     */
    public PUT_SLUG_VALIDATED_EXACT<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
    ): ExpressRouter {
        const middlewares = CustomRequestHandler.createHandler(
            { request: requestConfig, response: responseConfig },
            handler,
        );

        const exactPath = this.convertSlugsToPath(slug);
        this.router.put(
            this.toExactRegExp(exactPath),
            ...this.consumeWith('PUT', exactPath),
            ...middlewares,
        );

        this.registerRouteDoc('PUT', exactPath, {
            requestConfig,
            responseConfig,
        });

        return this;
    }

    /**
     * # DELETE_SLUG_VALIDATED
     * 검증된 DELETE 슬러그 요청 처리
     * @param exact true이면 하위 경로 매칭 방지 (기본값 false)
     */
    public DELETE_SLUG_VALIDATED<
        TConfig extends RequestConfig,
        R,
        const Sz extends ResponseSerializer<Awaited<R>>,
    >(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: (
            req: ValidatedRequest<TConfig>,
            res: Response,
            injected: Injectable,
            repo: typeof repositoryManager,
            db: typeof prismaManager,
        ) => R | Promise<R>,
        options: { exact?: boolean; serialize: Sz } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean } & RouteDocOptions,
    ): ExpressRouter;
    public DELETE_SLUG_VALIDATED<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
        options?: { exact?: boolean; serialize?: ResponseSerializer<any> } & RouteDocOptions,
    ): ExpressRouter {
        // 헬퍼 메서드를 통해 호출자 위치 정보 획득
        const { filePath, lineNumber } = this.getCallerSourceInfo();

        const middlewares = CustomRequestHandler.createHandler(
            {
                request: requestConfig,
                response: responseConfig,
                serialize: options?.serialize,
                sourceInfo: { filePath, lineNumber },
            },
            handler,
        );
        this.assertNoPathSlugConflict(options);
        const slugPath = this.convertSlugsToPath(slug);

        this.registerRouteDoc(
            'DELETE',
            slugPath,
            {
                requestConfig,
                responseConfig,
            },
            options,
        );

        if (options?.exact) {
            // 정확한 매칭: 하위 경로에 영향을 주지 않음
            this.router.delete(
                slugPath,
                this.makeExactMatchMiddleware(slug),
                ...this.consumeWith('DELETE', slugPath),
                ...middlewares,
            );
        } else {
            // 기본 동작: 하위 경로도 매칭
            this.router.delete(slugPath, ...this.consumeWith('DELETE', slugPath), ...middlewares);
        }

        return this;
    }

    /**
     * # DELETE_SLUG_VALIDATED_EXACT
     * 검증된 DELETE 슬러그 요청 처리 (정확한 경로 매칭)
     */
    public DELETE_SLUG_VALIDATED_EXACT<TConfig extends RequestConfig>(
        slug: string[],
        requestConfig: TConfig,
        responseConfig: ResponseConfig,
        handler: ValidatedHandlerFunction<TConfig>,
    ): ExpressRouter {
        const middlewares = CustomRequestHandler.createHandler(
            { request: requestConfig, response: responseConfig },
            handler,
        );

        const exactPath = this.convertSlugsToPath(slug);
        this.router.delete(
            this.toExactRegExp(exactPath),
            ...this.consumeWith('DELETE', exactPath),
            ...middlewares,
        );

        this.registerRouteDoc('DELETE', exactPath, {
            requestConfig,
            responseConfig,
        });

        return this;
    }

    /**
     * CRUD 자동 생성 메서드
     * 완전한 REST API CRUD 엔드포인트를 자동으로 생성합니다
     *
     * 생성되는 라우트:
     * - GET / (index) - 리스트 조회 with 필터링, 정렬, 페이지네이션
     * - GET /:identifier (show) - 단일 데이터 조회
     * - POST / (create) - 새로운 데이터 생성
     * - PUT /:identifier (update) - 데이터 전체 수정
     * - PATCH /:identifier (update) - 데이터 부분 수정
     * - DELETE /:identifier (destroy) - 데이터 삭제
     *
     * @param databaseName 사용할 데이터베이스 이름
     * @param modelName 대상 모델 이름 (복수형 변환을 위해 단수형 사용)
     * @param options CRUD 옵션 설정
     */
    public CRUD<T extends DatabaseNamesUnion, M extends ModelNamesFor<T> = ModelNamesFor<T>>(
        databaseName: T,
        modelName: M,
        options?: {
            /** CRUD 액션 생성 및 설정 */
            only?: ('index' | 'show' | 'create' | 'update' | 'destroy' | 'recover')[];
            except?: ('index' | 'show' | 'create' | 'update' | 'destroy' | 'recover')[];

            /** Primary key 필드명 지정(기본값: 'id') */
            primaryKey?: string;

            /** Primary key 값 변환 파서 */
            primaryKeyParser?: (value: string) => any;

            /**
             * JSON:API 리소스 타입.
             * 기본값: 라우트 baseUrl 의 마지막 세그먼트 (없으면 `modelName.toLowerCase()`).
             */
            resourceType?: string;

            /**
             * includeMerge: true시 included 배열 attributes가 관계명으로 병합 (기본값: false)
             */
            includeMerge?: boolean;

            /**
             * 클라이언트 ?include= 의 최대 개수 (DoS 방지).
             * 미지정 시 무제한.
             */
            maxIncludeCount?: number;

            /**
             * 클라이언트 ?include= 한 항목의 최대 점 깊이 (예: a.b.c → 3).
             * 미지정 시 무제한.
             */
            maxIncludeDepth?: number;

            /**
             * 허용된 include 경로 화이트리스트.
             * 미지정 시 모든 관계 허용. 지정 시 목록에 없는 경로는 400 으로 거부.
             * 정확 일치 또는 허용 경로의 얕은 부분 경로(prefix)가 허용된다.
             */
            allowedIncludes?: string[];

            /**
             * 서버에서 항상 함께 로드할 관계 (eager-load).
             * 클라이언트 요청과 병합되며 정책 검증을 우회한다.
             *
             * NOTE: 클라이언트가 ?select= 를 보내면 Prisma 쿼리는 select 우선 정책으로
             *       include 가 무시된다 (PrismaQueryBuilder.buildFindManyOptions 참고).
             *       즉 select 사용 시 defaultIncludes 의 eager-load 효과는 보장되지 않는다.
             */
            defaultIncludes?: string[];

            /** Soft Delete 설정 */
            softDelete?: {
                enabled: boolean;
                field: string;
            };

            /** 미들웨어 */
            middleware?: {
                index?: MiddlewareHandlerFunction[];
                show?: MiddlewareHandlerFunction[];
                create?: MiddlewareHandlerFunction[];
                update?: MiddlewareHandlerFunction[];
                destroy?: MiddlewareHandlerFunction[];
                recover?: MiddlewareHandlerFunction[];
            };

            /** 요청 검증 설정 */
            validation?: {
                create?: RequestConfig;
                update?: RequestConfig;
                recover?: RequestConfig;
            };

            /** 훅 설정 */
            hooks?: {
                // 조회용 훅 (쿼리 조건 가공용)
                beforeIndex?: (
                    queryOptions: ExtractFindManyArgsType<T, M>,
                    req: Request,
                ) => Promise<ExtractFindManyArgsType<T, M>> | ExtractFindManyArgsType<T, M>;

                beforeShow?: (
                    findOptions: ExtractFindUniqueArgsType<T, M>,
                    req: Request,
                ) => Promise<ExtractFindUniqueArgsType<T, M>> | ExtractFindUniqueArgsType<T, M>;

                // 생성용 훅
                beforeCreate?: (
                    data: ExtractModelType<T, M>,
                    req: Request,
                ) => Promise<ExtractModelType<T, M>> | ExtractModelType<T, M>;
                afterCreate?: (
                    result: ExtractModelResultType<T, M>,
                    req: Request,
                ) => Promise<ExtractModelResultType<T, M>> | ExtractModelResultType<T, M>;

                // 수정용 훅
                beforeUpdate?: (
                    data: Partial<ExtractModelType<T, M>>,
                    req: Request,
                ) => Promise<Partial<ExtractModelType<T, M>>> | Partial<ExtractModelType<T, M>>;
                afterUpdate?: (
                    result: ExtractModelResultType<T, M>,
                    req: Request,
                ) => Promise<ExtractModelResultType<T, M>> | ExtractModelResultType<T, M>;

                // 삭제용 훅
                beforeDestroy?: (id: any, req: Request) => Promise<void> | void;
                afterDestroy?: (id: any, req: Request) => Promise<void> | void;

                // 복구용 훅
                beforeRecover?: (id: any, req: Request) => Promise<void> | void;
                afterRecover?: (
                    result: ExtractModelResultType<T, M>,
                    req: Request,
                ) => Promise<ExtractModelResultType<T, M>> | ExtractModelResultType<T, M>;
            };

            /**
             * 응답 정제(root 리소스). 기존 ResponseSerializer 재사용({pick}/{omit}/함수).
             * primary 모델로 강타입. JSON:API 식별자(primaryKey)는 항상 보존된다.
             */
            serialize?: ResponseSerializer<ExtractModelType<T, M>>;

            /**
             * 관계 리소스 정제. 키 = ?include= 경로(예: 'posts', 'posts.author').
             * raw 데이터 전처리로 적용되어 includeMerge 양 모드에서 동일하게 동작한다.
             * 어떤 serializer 결과든 included 리소스의 식별자(id)는 보존된다.
             */
            serializeIncludes?: Record<string, ResponseSerializer<any>>;
        },
    ): ExpressRouter {
        // CRUD 엔진은 CrudRouteBuilder 로 분리됨(Step 3). ExpressRouter 는 컨텍스트로 위임만 한다.
        // `this` 가 CrudBuilderContext 를 구조적으로 만족한다.
        // CRUD() 한 번의 호출이 여러 router.<verb>() 등록으로 펼쳐진다 — WITH() 가 앞에
        // 있었다면 "다음 라우트 등록"은 CRUD 가 만드는 라우트 전체로 해석한다(개별
        // 액션만 거르고 싶다면 기존 options.middleware.{index,show,...} 를 쓴다).
        this.withQueueAppliedDuring(`CRUD ${String(modelName)}`, () => {
            new CrudRouteBuilder(this as RouterContext).build(
                databaseName,
                modelName as string,
                options,
            );
        });

        return this;
    }

    /**
     * UUID 전용 파서 (검증 포함)
     * 순수 구현은 ./primaryKeyParsers 로 추출; 문서화된 public API 보존을 위해 정적 별칭 유지
     */
    public static parseUuid = parseUuidImpl;

    /**
     * 문자열 그대로 반환하는 파서
     * 순수 구현은 ./primaryKeyParsers 로 추출; 문서화된 public API 보존을 위해 정적 별칭 유지
     */
    public static parseString = parseStringImpl;

    /**
     * 정수 전용 파서 (검증 포함)
     * 순수 구현은 ./primaryKeyParsers 로 추출; 문서화된 public API 보존을 위해 정적 별칭 유지
     */
    public static parseInt = parseIntImpl;

    /**
     * 문서화 등록 헬퍼
     * CrudRouteBuilder(CRUD 엔진)가 컨텍스트로 접근하므로 public.
     */
    public registerDocumentation(method: string, path: string, config: any): void {
        // CRUD 엔드포인트도 생성자 기본 태그를 따른다(미지정 시 빌드 단계에서 경로 자동 파생).
        const tags = config.tags ?? (this.defaultTag ? [this.defaultTag] : undefined);
        if (this.basePath) {
            DocumentationGenerator.registerRoute({
                method,
                path: this.getFullPath(path),
                contentType: 'jsonapi',
                ...config,
                ...(tags !== undefined ? { tags } : {}),
            });
        } else {
            this.pendingDocumentation.push({
                method,
                path,
                requestConfig: config.parameters
                    ? {
                          query: config.parameters.query,
                          params: config.parameters.params,
                          body: config.parameters.body,
                      }
                    : undefined,
                responseConfig: config.responses,
                // 확장(예: GET_REACT)이 contentType: 'html' 를 주면 그대로 보존(미지정 시 jsonapi 기본).
                contentType: config.contentType ?? 'jsonapi',
                // 지연 경로에서도 summary/tags 등 doc 메타를 보존(이전엔 유실됨).
                ...(config.summary !== undefined ? { summary: config.summary } : {}),
                ...(config.description !== undefined ? { description: config.description } : {}),
                ...(config.operationId !== undefined ? { operationId: config.operationId } : {}),
                ...(config.deprecated !== undefined ? { deprecated: config.deprecated } : {}),
                ...(tags !== undefined ? { tags } : {}),
            });
        }
    }

    /** Extension-registered router methods (name -> impl), for collision/idempotency tracking. */
    private static registeredExtensionMethods: Map<string, RouterMethodImpl> = new Map();

    /** Constructor-assigned instance fields (the RouterContext surface) an extension method must not shadow. */
    private static readonly reservedInstanceFields: ReadonlySet<string> = new Set([
        'router',
        'basePath',
        'schemaRegistry',
        'schemaAnalyzer',
        'defaultTag',
        'pendingWith',
        'withScopeRoute',
        'withGuardSeen',
        'unguardedAfterWith',
        'withRegistrationDepth',
    ]);

    /**
     * Register a new router method at runtime (used by the extension system).
     * Attaches a fluent wrapper to `ExpressRouter.prototype` so `router.<name>(...)`
     * delegates to `impl(routerContext, ...args)` and returns the router for chaining.
     *
     * Guards: re-registering the same name with the same impl is a no-op (safe under
     * reload); a different impl for an existing name, or any name that collides with a
     * built-in ExpressRouter member, throws.
     */
    public static registerMethod(name: string, impl: RouterMethodImpl): void {
        if (!name || typeof name !== 'string') {
            throw new Error('[kusto] registerMethod requires a non-empty method name.');
        }
        if (typeof impl !== 'function') {
            throw new Error(
                `[kusto] Router method '${name}' implementation must be a function (got ${typeof impl}).`,
            );
        }
        const existing = ExpressRouter.registeredExtensionMethods.get(name);
        if (existing) {
            if (existing === impl) return; // idempotent
            throw new Error(
                `[kusto] Router method '${name}' is already registered by another extension.`,
            );
        }
        // Reject both prototype members (verbs/build/CRUD/Object.prototype) and constructor-assigned
        // instance fields (router/basePath/...), which are not on the prototype at registration time.
        if (name in ExpressRouter.prototype || ExpressRouter.reservedInstanceFields.has(name)) {
            throw new Error(
                `[kusto] Router method '${name}' conflicts with a built-in ExpressRouter member.`,
            );
        }
        ExpressRouter.registeredExtensionMethods.set(name, impl);
        (ExpressRouter.prototype as Record<string, any>)[name] = function (
            this: ExpressRouter,
            ...args: any[]
        ) {
            // 확장 메서드(예: GET_REACT)도 하나의 라우트 등록으로 취급한다 — 앞선
            // WITH() 큐가 있으면 이 호출이 그동안 만드는 router.<verb>() 등록 전부에
            // 붙는다. impl() 은 built-in 동사 메서드가 아니라 원시 `ctx.router` 를
            // 직접 쓰므로, consumeWith() 를 스스로 부를 수 없다 — 대신 여기서 대신
            // 소비해 impl 실행 동안 router 등록 메서드에 임시로 끼워 넣는다.
            this.withQueueAppliedDuring(name, () => {
                impl(this as unknown as RouterContext, ...args);
            });
            return this;
        };
    }

    /** Test-only: remove all extension-registered router methods (restores a clean prototype). */
    public static clearExtensionMethods(): void {
        for (const name of ExpressRouter.registeredExtensionMethods.keys()) {
            delete (ExpressRouter.prototype as Record<string, any>)[name];
        }
        ExpressRouter.registeredExtensionMethods.clear();
    }

    public build(): Router {
        this.assertNoPendingWith();
        this.assertNoUnguardedAfterWith();
        const router = this.router;

        // ExpressRouter 인스턴스의 참조를 통해 setBasePath 호출이 가능하도록 함
        (router as any).setBasePath = (path: string) => {
            this.setBasePath(path);
            return router;
        };
        return router; // 최종 Express Router 인스턴스 반환
    }
}
