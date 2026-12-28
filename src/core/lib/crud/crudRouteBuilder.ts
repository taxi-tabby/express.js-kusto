import type { NextFunction, Request, Response } from 'express';
import { prismaManager } from '@lib/data/database/prismaManager';
import {
    PrismaQueryBuilder,
    type CrudQueryParams,
    type PageParam,
    type RelationGuard,
} from '@lib/crud/crudHelpers';
import { CrudClientError } from '@lib/crud/crudClientError';
import { atomicHandler } from '@lib/crud/crudAtomic';
import { rejectFormBody, sendCrudError } from '@lib/crud/crudErrorResponse';
import { CrudRuntime, type CrudOptions } from '@lib/crud/crudRuntime';
import {
    AFTER_COMMIT_FAILED,
    collectionDocument,
    linkageDocument,
    relatedDocument,
    resourceDocument,
    savedDocument,
} from '@lib/crud/crudResponses';
import {
    prepareCreate,
    prepareDestroy,
    prepareRecover,
    prepareRelationChange,
    prepareUpdate,
    runWrite,
    type RelationChange,
} from '@lib/crud/crudWrites';
import {
    ALLOW_ALL,
    ATTRIBUTE_ACTIONS,
    CRUD_ACTIONS_WITH_RECOVER,
    DEFAULT_MAX_PAGE_SIZE,
    ROW_ACTIONS,
    isFieldChoice,
} from '@lib/crud/crudConstants';
import { ERROR_CODES } from '@lib/http/errors/errorCodes';
import {
    jsonApiCollectionResponse,
    jsonApiResponse,
    jsonApiBody,
    jsonApiErrorResponse,
} from '@lib/devtools/documentation';
import { JSON_API_CONTENT_TYPE, JSON_API_VERSION } from '@lib/crud/jsonApiConstants';
import { log } from '@ext/winston';
import type { HandlerFunction, RouterContext } from '@lib/http/routing/expressRouter';

/**
 * Capabilities the CrudRouteBuilder needs from the ExpressRouter that drives it.
 * Aliased to the shared {@link RouterContext} (single source of truth); on `CRUD()`
 * delegation `this` (an ExpressRouter instance) is passed through as the context.
 */
export type CrudBuilderContext = RouterContext;

type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** 페이지 지정이 없거나 잘못됐으면 400. */
export function assertPagination(page: PageParam | undefined, maxPageSize: number): void {
    const reject = (message: string, code: string) => new CrudClientError(message, 400, code);
    if (!page) {
        throw reject(
            'Pagination is required. You must specify either page-based pagination (page[number] & page[size]) or cursor-based pagination (page[cursor] & page[size])',
            ERROR_CODES.PAGINATION_REQUIRED,
        );
    }
    // 방식을 섞으면 어느 것을 따를지 정해지지 않는다.
    const modes = [page.number, page.offset, page.cursor].filter((value) => value !== undefined);
    const byOffset = page.offset !== undefined;
    const valid = byOffset
        ? (page.offset ?? -1) >= 0
        : page.cursor !== undefined
          ? page.cursor !== ''
          : (page.number ?? 0) > 0;
    if (modes.length > 1 || !valid) {
        throw reject(
            'Invalid pagination parameters. Specify exactly one of page[number] (1 or more), page[offset] (0 or more) or page[cursor]',
            ERROR_CODES.INVALID_PAGINATION_PARAMS,
        );
    }
    const [name, size] = byOffset ? ['page[limit]', page.limit] : ['page[size]', page.size];
    if (!size || size <= 0) {
        throw reject(
            `${name} parameter is required and must be greater than 0`,
            ERROR_CODES.INVALID_PAGE_SIZE,
        );
    }
    if (size > maxPageSize) {
        throw reject(`${name} must not exceed ${maxPageSize}`, ERROR_CODES.INVALID_PAGE_SIZE);
    }
}

/** 본문 없는 쓰기가 저장은 됐지만 after 훅이 실패했을 때의 응답 문서 */
const AFTER_FAILED_DOCS = {
    type: 'object',
    description: 'Saved, but the after hook failed (meta.afterCommitFailed)',
    required: ['meta'],
    properties: { meta: { type: 'object' } },
};

/**
 * CRUD 엔진의 라우트 등록 (JSON:API v1.1).
 *
 * 여기서는 어떤 라우트를 만들지와 요청 → 규칙 → 응답의 순서만 정한다. 접근 규칙은
 * `crudFieldPolicy` · `crudRuntime`, 쓰기는 `crudWrites`, 응답 모양은 `crudResponses` 에 있다.
 * 공유 능력(핸들러 감싸기, 문서 등록)은 {@link CrudBuilderContext} 로 부른다.
 */
export class CrudRouteBuilder {
    constructor(private ctx: CrudBuilderContext) {}

    /** `ExpressRouter.CRUD()` 의 본문 */
    public build(databaseName: string, modelName: string, options?: CrudOptions): void {
        const target = `${databaseName}.${modelName}`;
        const actions = this.getEnabledActions(target, options);
        this.assertAttributesChosen(target, actions, options);
        const rowActions = this.getRowActions(actions, options);
        this.assertFieldsChosen(target, rowActions, options);
        // Schema API 등록. 켜졌는지는 레지스트리가 판단한다. 경로는 build() 뒤에 정해지므로 함수로 준다.
        this.ctx.schemaRegistry.registerSchema(
            databaseName,
            modelName,
            () => this.ctx.basePath,
            options as any,
        );

        const rt = new CrudRuntime(
            databaseName,
            prismaManager.getWrap(databaseName as any),
            modelName,
            options,
        );
        if (!rt.policy.hasSchema) {
            log.Warn(
                `CRUD ${databaseName}.${modelName}: schema.prisma could not be read; field checks fall back to serializer options only`,
            );
        }
        const enabled = (action: string) => actions.includes(action);
        if (rowActions.length > 0) this.checkRelations(target, rt);

        if (enabled('index')) this.setupIndexRoute(rt);
        if (enabled('show')) this.setupShowRoute(rt);
        if (enabled('create')) this.setupCreateRoute(rt);
        if (enabled('update')) this.setupUpdateRoute(rt);
        if (enabled('destroy')) this.setupDestroyRoute(rt);
        // `/atomic` 과 관계 라우트는 별도 액션이 아니라 위 액션들의 다른 입구다.
        if (options?.atomic !== false && ['create', 'update', 'destroy'].some(enabled)) {
            this.setupAtomicRoute(rt, actions);
        }
        if (enabled('recover') && rt.softDeleteField) this.setupRecoverRoute(rt);
        if (enabled('show')) this.setupRelationReadRoutes(rt);
        if (enabled('update')) this.setupRelationWriteRoutes(rt);
    }

    /** 켜진 액션 목록. `only` 가 `except` 보다 우선한다. 둘 다 없으면 부팅을 막는다. */
    private getEnabledActions(target: string, options?: CrudOptions): string[] {
        if (!options?.only && !options?.except) {
            const all = CRUD_ACTIONS_WITH_RECOVER.map((action) => `'${action}'`).join(', ');
            throw new Error(
                `[kusto] CRUD ${target}: 여는 액션을 적어야 합니다. ` +
                    `읽기만 열려면 { only: ['index', 'show'] }, ` +
                    `전부 열려면 { only: [${all}] }, ` +
                    `일부만 빼려면 { except: ['destroy'] } 처럼 적으세요. ` +
                    '쓰기 액션을 연다면 인증도 확인하세요.',
            );
        }
        if (options.only && options.except) {
            log.Warn('CRUD options "only" and "except" are both set; "except" is ignored');
        }
        if (options.only) return [...options.only];
        return CRUD_ACTIONS_WITH_RECOVER.filter((action) => !options.except?.includes(action));
    }

    /** 생성·수정을 열면서 받을 속성을 적지 않으면 `role` 같은 필드까지 열리므로 부팅을 막는다. */
    private assertAttributesChosen(target: string, actions: string[], options?: CrudOptions): void {
        const writes = ATTRIBUTE_ACTIONS.filter((action) => actions.includes(action));
        if (writes.length === 0 || options?.allowedAttributes) return;
        throw new Error(
            `[kusto] CRUD ${target}: ${writes.join(', ')} 을(를) 열려면 클라이언트가 보낼 수 있는 ` +
                `속성과 관계를 적어야 합니다. { allowedAttributes: ['title', 'author'] } 처럼 적으세요. ` +
                `전부 받으려면 { allowedAttributes: '${ALLOW_ALL}' } 입니다.`,
        );
    }

    /** 켜진 액션 가운데 행을 돌려주는 것. 복구 라우트는 soft delete 가 켜져 있을 때만 생긴다. */
    private getRowActions(actions: string[], options?: CrudOptions): string[] {
        return ROW_ACTIONS.filter(
            (action) =>
                actions.includes(action) && (action !== 'recover' || options?.softDelete?.enabled),
        );
    }

    /** 행을 돌려주면서 내보낼 필드를 적지 않으면 `passwordHash` 같은 필드까지 나가므로 부팅을 막는다. */
    private assertFieldsChosen(target: string, rows: string[], options?: CrudOptions): void {
        if (rows.length === 0 || isFieldChoice(options?.serialize)) return;
        throw new Error(
            `[kusto] CRUD ${target}: ${rows.join(', ')} 을(를) 열려면 응답에 내보낼 필드를 적어야 합니다. ` +
                `{ serialize: { pick: ['title'] } } 처럼 적으세요. ` +
                `나중에 더할 필드까지 전부 내보내려면 { serialize: '${ALLOW_ALL}' } 입니다.`,
        );
    }

    /** 열린 관계마다 내보낼 필드를 골랐는지 본다. 가려져서 나가지 않는 관계는 알려만 준다. */
    private checkRelations(target: string, rt: CrudRuntime): void {
        const unchosen = rt.policy.unchosenRelations();
        if (unchosen.length > 0) {
            const paths = unchosen.map((path) => `'${path}'`).join(', ');
            throw new Error(
                `[kusto] CRUD ${target}: 연 관계 ${paths} 에서 내보낼 필드를 적어야 합니다. ` +
                    `{ serializeIncludes: { '${unchosen[0]}': { pick: ['name'] } } } 처럼 적으세요. ` +
                    `연 관계의 필드를 전부 내보내려면 { serializeIncludes: '${ALLOW_ALL}' } 입니다.`,
            );
        }
        const unreachable = rt.policy.unreachableIncludes();
        if (unreachable.length > 0) {
            log.Warn(
                `CRUD ${target}: relations ${unreachable.join(', ')} are listed in allowedIncludes or defaultIncludes but never returned; add them to the parent's pick or fix the name`,
            );
        }
    }

    /** 본문 없는 쓰기의 응답. 저장 뒤의 일이 실패했으면 알릴 본문이 필요하므로 204 대신 200 이다. */
    private sendEmpty(res: Response, afterFailed: boolean): void {
        if (!afterFailed) {
            res.status(204).end();
            return;
        }
        res.status(200).json({ jsonapi: { version: JSON_API_VERSION }, meta: AFTER_COMMIT_FAILED });
    }

    /**
     * 액션 하나의 라우트를 등록한다: 그 액션의 미들웨어 → 핸들러 → 공통 오류 응답.
     * `router.<verb>()` 를 써야 한다 — `WITH()` 가 이 메서드들을 감싸 보호를 건다.
     */
    private route(
        rt: CrudRuntime,
        action: string,
        verb: Verb,
        path: string,
        run: (req: Request, res: Response) => Promise<unknown>,
        guard?: (req: Request, res: Response, next: NextFunction) => void,
    ): void {
        const handler: HandlerFunction = async (req, res) => {
            try {
                res.setHeader('Content-Type', JSON_API_CONTENT_TYPE);
                res.vary('Accept');
                if (action === 'create' || action === 'update') rejectFormBody(req);
                await run(req, res);
            } catch (error: any) {
                this.fail(rt, req, res, error);
            }
        };
        const middlewares = (rt.options.middleware?.[action] ?? []).map((middleware) =>
            this.ctx.wrapMiddleware(middleware),
        );
        this.ctx.router[verb](
            path,
            ...(guard ? [guard] : []),
            ...middlewares,
            this.ctx.wrapHandler(handler),
        );
    }

    private fail(rt: CrudRuntime, req: Request, res: Response, error: any): void {
        sendCrudError(res, error, req);
        const message = `CRUD ${req.method} failed for ${rt.modelName}`;
        // 4xx 는 요청의 잘못이다. 오류 로그를 클라이언트가 채우게 두지 않는다.
        if (res.statusCode >= 500) log.Error(message, { error });
        else log.Debug(message, { status: res.statusCode, error: error?.message });
    }

    private setupIndexRoute(rt: CrudRuntime): void {
        const { modelName, options } = rt;
        const maxPageSize = options.maxPageSize ?? DEFAULT_MAX_PAGE_SIZE;

        this.route(rt, 'index', 'get', '/', async (req, res) => {
            const params = rt.parseQuery(req);
            assertPagination(params.page, maxPageSize);
            const byCursor = params.page?.cursor !== undefined && params.page.number === undefined;
            // Prisma 의 커서 조건은 관계가 빈 행을 만나면 남은 행을 모두 놓친다.
            const canUseCursor = !params.sort?.some(({ field }) =>
                rt.graph.crossesNullable(modelName, field.replace(/^relationships\./, '')),
            );
            if (byCursor && !canUseCursor) {
                throw new CrudClientError(
                    'page[cursor] cannot be combined with sorting through an optional relationship; use page[number] or page[offset]',
                    400,
                    ERROR_CODES.INVALID_SORT,
                    { parameter: 'sort' },
                );
            }

            const guard = await rt.relationGuard(req);
            let find = this.indexQuery(rt, params, byCursor, guard);
            const pageSize = find.take;
            find = (await options.hooks?.beforeIndex?.(find, req)) || find;
            find = rt.guarded(find, guard);

            const conditions = [
                find.where,
                rt.includesDeleted(req) ? undefined : rt.aliveCondition,
                await rt.scope(req),
            ].filter(Boolean);
            const where = conditions.length > 1 ? { AND: conditions } : conditions[0];
            if (byCursor) {
                // 볼 수 없는 행을 기준으로 삼으면 그 행의 정렬 값이 위치로 드러난다.
                const at = { AND: [find.cursor, where].filter(Boolean) };
                if (!(await rt.model.findFirst({ where: at }))) {
                    throw new CrudClientError(
                        'page[cursor] does not point to an item in this list',
                        400,
                        ERROR_CODES.INVALID_PAGINATION_PARAMS,
                        { parameter: 'page[cursor]' },
                    );
                }
            }
            // 커서 방식은 한 행을 더 읽어 다음 쪽이 있는지 안다 (훅이 take 를 바꿨으면 그대로 둔다).
            const peeks = byCursor && find.take === pageSize;
            const [found, total] = await Promise.all([
                rt.model.findMany({
                    ...find,
                    ...(where && { where }),
                    ...(peeks && { take: pageSize + 1 }),
                }),
                rt.model.count({ where }),
            ]);
            const rows = peeks ? found.slice(0, pageSize) : found;
            const { page = {} } = params;
            const seen = (page.offset ?? ((page.number ?? 1) - 1) * (page.size ?? 0)) + rows.length;
            const hasMore = byCursor ? found.length > rows.length : seen < total;
            const lastId = rows[rows.length - 1]?.[rt.primaryKey];
            const hasCursor = canUseCursor && lastId !== undefined && lastId !== null;
            if (byCursor && hasMore && !hasCursor) {
                // 조용히 끝내면 클라이언트는 마지막 쪽으로 안다.
                throw new CrudClientError(
                    `page[cursor] cannot continue after an item without "${rt.primaryKey}"; use page[number] or page[offset]`,
                    400,
                    ERROR_CODES.INVALID_PAGINATION_PARAMS,
                    { parameter: 'page[cursor]' },
                );
            }
            const nextCursor = hasMore && hasCursor ? String(lastId) : undefined;
            res.json(await collectionDocument(rt, req, rows, total, params, nextCursor));
        });

        this.ctx.registerDocumentation('GET', '/', {
            summary: `Get ${modelName} list with required pagination, optional filtering and sorting`,
            parameters: { query: this.indexQueryDocs(rt, maxPageSize) },
            responses: {
                200: jsonApiCollectionResponse(modelName, rt.databaseName),
                400: jsonApiErrorResponse(400),
            },
        });
    }

    private indexQuery(
        rt: CrudRuntime,
        params: CrudQueryParams,
        byCursor: boolean,
        guard: RelationGuard,
    ): any {
        const { page, sort, filter } = params;
        const find: any = {
            ...PrismaQueryBuilder.buildFindManyOptions({ page, sort, filter }, null, {
                graph: rt.graph,
                modelName: rt.modelName,
                guard,
            }),
            ...rt.readShape(params),
        };
        if (byCursor) find.cursor = { [rt.primaryKey]: rt.parseId(page?.cursor) };
        // 순서가 정해져 있지 않으면 쪽 사이에서 행이 빠지거나 겹친다.
        const hasKey =
            !rt.policy.hasSchema || rt.graph.field(rt.modelName, rt.primaryKey) !== undefined;
        const sortsByKey = sort?.some(({ field }) => field === rt.primaryKey);
        if (hasKey && !sortsByKey) {
            find.orderBy = [...(find.orderBy ?? []), { [rt.primaryKey]: 'asc' }];
        }
        return find;
    }

    private setupShowRoute(rt: CrudRuntime): void {
        const { modelName, primaryKey } = rt;
        const path = `/:${primaryKey}`;
        this.route(rt, 'show', 'get', path, async (req, res) => {
            const id = rt.idFrom(req);
            const params = rt.parseQuery(req);
            const row = await rt.findForShow(req, id, rt.readShape(params));
            res.json(await resourceDocument(rt, req, row, 'show', params));
        });

        this.ctx.registerDocumentation('GET', path, {
            summary: `Get single ${modelName} by ${primaryKey}`,
            parameters: {
                params: this.idDocs(rt),
                query: {
                    include: {
                        type: 'string',
                        required: false,
                        description: 'Related resources to include',
                    },
                    ...this.includeDeletedDocs(rt),
                },
            },
            responses: {
                200: jsonApiResponse(modelName, 200, rt.databaseName),
                400: jsonApiErrorResponse(400),
                404: jsonApiErrorResponse(404),
                ...(rt.softDeleteField && { 410: jsonApiErrorResponse(410) }),
            },
        });
    }

    /** 쓰기 응답의 `?include=`. select 는 after 훅이 받을 행을 줄이므로 적용하지 않는다. */
    private async writeParams(
        rt: CrudRuntime,
        req: Request,
    ): Promise<{ params: CrudQueryParams; include: any }> {
        const { select: _select, ...params } = rt.parseQuery(req);
        return {
            params,
            include: rt.guarded(rt.readShape(params), await rt.relationGuard(req)).include,
        };
    }

    private setupCreateRoute(rt: CrudRuntime): void {
        const { modelName } = rt;
        this.route(rt, 'create', 'post', '/', async (req, res) => {
            const { params, include } = await this.writeParams(rt, req);
            const saved = await runWrite(rt, await prepareCreate(rt, req, include));
            res.status(201).json(
                await savedDocument(rt, req, saved, (row) =>
                    resourceDocument(rt, req, row, 'create', params),
                ),
            );
        });

        this.ctx.registerDocumentation('POST', '/', {
            summary: `Create new ${modelName} (JSON:API)`,
            parameters: { body: jsonApiBody(modelName, 'create', rt.databaseName) },
            responses: {
                201: jsonApiResponse(modelName, 201, rt.databaseName),
                400: jsonApiErrorResponse(400),
                422: jsonApiErrorResponse(422),
            },
        });
    }

    private setupUpdateRoute(rt: CrudRuntime): void {
        const { modelName, primaryKey } = rt;
        const path = `/:${primaryKey}`;
        for (const verb of ['put', 'patch'] as const) {
            this.route(rt, 'update', verb, path, async (req, res) => {
                const { params, include } = await this.writeParams(rt, req);
                const saved = await runWrite(rt, await prepareUpdate(rt, req, include));
                res.json(
                    await savedDocument(rt, req, saved, (row) =>
                        resourceDocument(rt, req, row, 'update', params),
                    ),
                );
            });
            this.ctx.registerDocumentation(verb.toUpperCase(), path, {
                summary: `Update ${modelName} by ${primaryKey} (JSON:API)`,
                parameters: {
                    params: this.idDocs(rt),
                    body: jsonApiBody(modelName, 'update', rt.databaseName),
                },
                responses: {
                    200: jsonApiResponse(modelName, 200, rt.databaseName),
                    400: jsonApiErrorResponse(400),
                    404: jsonApiErrorResponse(404),
                    422: jsonApiErrorResponse(422),
                },
            });
        }
    }

    private setupDestroyRoute(rt: CrudRuntime): void {
        const { modelName, primaryKey, softDeleteField } = rt;
        const path = `/:${primaryKey}`;
        this.route(rt, 'destroy', 'delete', path, async (req, res) => {
            const { row, afterFailed } = await runWrite(rt, await prepareDestroy(rt, req));
            if (!softDeleteField) {
                this.sendEmpty(res, afterFailed);
                return;
            }
            const timestamp = new Date().toISOString();
            res.status(200).json({
                jsonapi: { version: JSON_API_VERSION },
                meta: {
                    operation: 'soft_delete',
                    timestamp,
                    [softDeleteField]: row[softDeleteField],
                    ...(afterFailed && AFTER_COMMIT_FAILED),
                },
                metadata: {
                    operation: 'soft_delete',
                    timestamp,
                    affectedCount: 1,
                    wasSoftDeleted: false,
                },
            });
        });

        this.ctx.registerDocumentation('DELETE', path, {
            summary: `${softDeleteField ? 'Soft delete' : 'Delete'} ${modelName} by ${primaryKey} (JSON:API)`,
            parameters: { params: this.idDocs(rt) },
            responses: {
                ...(softDeleteField
                    ? {
                          200: {
                              type: 'object',
                              required: ['meta'],
                              properties: { meta: { type: 'object' } },
                          },
                          410: jsonApiErrorResponse(410),
                      }
                    : {
                          200: AFTER_FAILED_DOCS,
                          204: {
                              type: 'object',
                              description: 'Successfully deleted (no content)',
                          },
                      }),
                404: jsonApiErrorResponse(404),
            },
        });
    }

    private setupRecoverRoute(rt: CrudRuntime): void {
        const { modelName, primaryKey, options } = rt;
        const path = `/:${primaryKey}/recover`;
        this.route(rt, 'recover', 'post', path, async (req, res) => {
            const saved = await runWrite(rt, await prepareRecover(rt, req));
            res.json(
                await savedDocument(rt, req, saved, async (row) => {
                    const document = await resourceDocument(rt, req, row, 'recover');
                    return {
                        ...document,
                        meta: { operation: 'recover', timestamp: document.metadata.timestamp },
                        metadata: { ...document.metadata, wasSoftDeleted: true },
                    };
                }),
            );
        });

        this.ctx.registerDocumentation('POST', path, {
            summary: `Recover soft-deleted ${modelName} by ${primaryKey} (JSON:API)`,
            parameters: { params: this.idDocs(rt), body: options.validation?.recover?.body },
            responses: {
                200: jsonApiResponse(modelName, 200, rt.databaseName),
                404: jsonApiErrorResponse(404),
                409: jsonApiErrorResponse(409),
            },
        });
    }

    private setupAtomicRoute(rt: CrudRuntime, actions: readonly string[]): void {
        const handler = atomicHandler(rt, this.ctx, actions);
        this.ctx.router.post(
            '/atomic',
            this.ctx.wrapMiddleware((req, res, next) => handler(req, res, next)),
        );

        this.ctx.registerDocumentation('POST', '/atomic', {
            summary: `Run several ${rt.modelName} writes in one transaction (JSON:API Atomic Operations)`,
            parameters: {
                body: {
                    type: 'object',
                    required: ['atomic:operations'],
                    properties: {
                        'atomic:operations': { type: 'array', items: { type: 'object' } },
                    },
                },
            },
            responses: {
                200: {
                    type: 'object',
                    required: ['atomic:results'],
                    properties: {
                        'atomic:results': { type: 'array', items: { type: 'object' } },
                    },
                },
                400: jsonApiErrorResponse(400),
                403: jsonApiErrorResponse(403),
                422: jsonApiErrorResponse(422),
            },
        });
    }

    private setupRelationReadRoutes(rt: CrudRuntime): void {
        const { modelName, primaryKey } = rt;
        const linkagePath = `/:${primaryKey}/relationships/:relationName`;
        const relatedPath = `/:${primaryKey}/:relationName`;

        this.route(rt, 'show', 'get', linkagePath, async (req, res) => {
            const name = this.exposedRelation(rt, req);
            const parent = await rt.findForShow(req, rt.idFrom(req), {}, name);
            res.json(await linkageDocument(rt, req, parent, name));
        });
        this.route(
            rt,
            'show',
            'get',
            relatedPath,
            async (req, res) => {
                const name = this.exposedRelation(rt, req);
                const { fields } = rt.parseQuery(req);
                const parent = await rt.findForShow(req, rt.idFrom(req), {}, name);
                res.json(await relatedDocument(rt, req, parent, name, { fields }));
            },
            // 관계가 아닌 이름은 이 라우트의 것이 아니다. 뒤에 등록한 `/:id/<이름>` 으로 넘긴다.
            (req, _res, next) =>
                rt.policy.isRelationExposed(String(req.params.relationName))
                    ? next()
                    : next('route'),
        );

        for (const [path, what] of [
            [linkagePath, 'relationship linkage'],
            [relatedPath, 'related resources'],
        ] as const) {
            this.ctx.registerDocumentation('GET', path, {
                summary: `Get ${modelName} ${what}`,
                parameters: { params: this.relationDocs(rt) },
                responses: {
                    200: {
                        type: 'object',
                        required: ['data'],
                        properties: { data: { description: 'Resource(s) or null' } },
                    },
                    404: jsonApiErrorResponse(404),
                },
            });
        }
    }

    private setupRelationWriteRoutes(rt: CrudRuntime): void {
        const path = `/:${rt.primaryKey}/relationships/:relationName`;
        const changes: [Verb, RelationChange, string][] = [
            ['post', 'add', 'Add to'],
            ['patch', 'replace', 'Replace'],
            ['delete', 'remove', 'Remove from'],
        ];
        for (const [verb, change, label] of changes) {
            this.route(rt, 'update', verb, path, async (req, res) => {
                const contentType = req.get('Content-Type');
                if (contentType && !contentType.includes(JSON_API_CONTENT_TYPE)) {
                    throw new CrudClientError(
                        `Content-Type must be ${JSON_API_CONTENT_TYPE}`,
                        415,
                        'INVALID_CONTENT_TYPE',
                    );
                }
                const name = String(req.params.relationName);
                if (rt.policy.hasSchema && !rt.graph.relation(rt.modelName, name)) {
                    throw rt.relationNotFound(name);
                }
                const prepared = await prepareRelationChange(rt, req, name, change);
                this.sendEmpty(res, (await runWrite(rt, prepared)).afterFailed);
            });
            this.ctx.registerDocumentation(verb.toUpperCase(), path, {
                summary: `${label} ${rt.modelName} relationship`,
                parameters: {
                    params: this.relationDocs(rt),
                    body: {
                        type: 'object',
                        required: ['data'],
                        properties: { data: { description: 'Resource identifier(s) or null' } },
                    },
                },
                responses: {
                    200: AFTER_FAILED_DOCS,
                    204: { type: 'object', description: 'Relationship updated (no content)' },
                    400: jsonApiErrorResponse(400),
                    404: jsonApiErrorResponse(404),
                    422: jsonApiErrorResponse(422),
                },
            });
        }
    }

    private exposedRelation(rt: CrudRuntime, req: Request): string {
        const name = String(req.params.relationName);
        if (!rt.policy.isRelationExposed(name)) throw rt.relationNotFound(name);
        return name;
    }

    private idDocs(rt: CrudRuntime) {
        return {
            [rt.primaryKey]: {
                type: 'string',
                required: true,
                description: `${rt.modelName} ${rt.primaryKey}`,
            },
        };
    }

    private relationDocs(rt: CrudRuntime) {
        return {
            ...this.idDocs(rt),
            relationName: { type: 'string', required: true, description: 'Relationship name' },
        };
    }

    private includeDeletedDocs(rt: CrudRuntime) {
        if (!rt.softDeleteField || !rt.options.softDelete?.allowIncludeDeleted) return {};
        return {
            include_deleted: {
                type: 'boolean',
                required: false,
                description: 'Include soft deleted items (default: false)',
            },
        };
    }

    private indexQueryDocs(rt: CrudRuntime, maxPageSize: number) {
        const text = (description: string) => ({ type: 'string', required: false, description });
        const number = (description: string) => ({ type: 'number', required: false, description });
        return {
            include: text(
                'Related resources to include (comma-separated). Example: author,comments.author',
            ),
            select: text('Fields to load (comma-separated). Example: title,author.name'),
            'fields[type]': text(
                'Sparse fieldsets - specify which fields to include for each resource type. Example: fields[post]=title,content&fields[user]=name',
            ),
            sort: text('Sort fields (prefix with - for desc). Example: -createdAt,title'),
            'page[number]': number('Page number, from 1 (use with page[size])'),
            'page[size]': number(`Page size (maximum: ${maxPageSize})`),
            'page[cursor]': text(
                'Id of the last item already received (alternative to page[number], use with page[size])',
            ),
            'page[offset]': number('Items to skip (alternative to page[number])'),
            'page[limit]': number(`Items to return with page[offset] (maximum: ${maxPageSize})`),
            'filter[field_op]': text(
                'Filter conditions. Operators: eq, ne, gt, gte, lt, lte, like, in, etc. Example: filter[status_eq]=active&filter[age_gte]=18',
            ),
            ...this.includeDeletedDocs(rt),
        };
    }
}
