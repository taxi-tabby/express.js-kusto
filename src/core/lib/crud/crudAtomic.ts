import type { NextFunction, Request, Response } from 'express';
import { ERROR_CODES } from '@lib/http/errors/errorCodes';
import { serialize } from '@lib/http/serialization/serializer';
import { CrudClientError } from '@lib/crud/crudClientError';
import { DEFAULT_MAX_ATOMIC_OPERATIONS } from '@lib/crud/crudConstants';
import { rejectFormBody, sendCrudError } from '@lib/crud/crudErrorResponse';
import { AFTER_COMMIT_FAILED, resourceObject, savedDocument } from '@lib/crud/crudResponses';
import type { CrudRuntime } from '@lib/crud/crudRuntime';
import {
    finishWrite,
    prepareCreate,
    prepareDestroy,
    prepareRelationChange,
    prepareUpdate,
    type PreparedWrite,
    type SavedWrite,
    type RelationChange,
} from '@lib/crud/crudWrites';
import {
    JSON_API_ATOMIC_CONTENT_TYPE,
    JSON_API_ATOMIC_EXT,
    JSON_API_VERSION,
} from '@lib/crud/jsonApiConstants';
import type { MiddlewareHandlerFunction, RouterContext } from '@lib/http/routing/expressRouter';

type Action = 'create' | 'update' | 'destroy';

interface AtomicOperation {
    action: Action;
    /** 개별 라우트였다면 썼을 메서드 */
    method: 'POST' | 'PATCH' | 'DELETE';
    id?: string;
    data?: unknown;
    relation?: { name: string; change: RelationChange };
}

/** 미들웨어가 `next(err)` 로 넘긴 오류. 개별 라우트처럼 앱의 오류 처리기로 보낸다. */
class MiddlewareFailure {
    constructor(readonly error: unknown) {}
}

const pointerTo = (index: number) => ({ pointer: `/atomic:operations/${index}` });

const isObject = (value: unknown): value is Record<string, any> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const invalid = (message: string): CrudClientError =>
    new CrudClientError(message, 400, ERROR_CODES.INVALID_REQUEST);

function idOf(holder: Record<string, any>, name: string): string | undefined {
    const { id } = holder;
    if (id === undefined || id === null) return undefined;
    if ((typeof id !== 'string' && typeof id !== 'number') || id === '') {
        throw invalid(`${name}.id must be a non-empty string`);
    }
    return String(id);
}

function parseOperation(raw: unknown): AtomicOperation {
    if (!isObject(raw)) throw invalid('Operation must be an object');
    const { ref, data } = raw;
    const op: unknown = raw.op;
    if (op !== 'add' && op !== 'update' && op !== 'remove') {
        throw invalid('Operation "op" must be one of add, update, remove');
    }
    if (raw.href !== undefined) throw invalid('Operation "href" is not supported; use "ref"');
    if (ref !== undefined && !isObject(ref)) throw invalid('Operation "ref" must be an object');
    if (ref?.lid !== undefined) throw invalid('Operation "ref.lid" is not supported; use "ref.id"');
    const refId = ref && idOf(ref, 'ref');

    if (ref?.relationship !== undefined) {
        if (typeof ref.relationship !== 'string')
            throw invalid('ref.relationship must be a string');
        if (refId === undefined) throw invalid('ref.id is required to change a relationship');
        const change = { add: 'add', update: 'replace', remove: 'remove' } as const;
        const method = { add: 'POST', update: 'PATCH', remove: 'DELETE' } as const;
        // 대상 없는 remove 는 단일 관계를 비우라는 뜻이다.
        const clears = op === 'remove' && data === undefined;
        return {
            action: 'update',
            method: method[op],
            id: refId,
            data: clears ? null : data,
            relation: { name: ref.relationship, change: clears ? 'replace' : change[op] },
        };
    }

    if (op === 'remove') {
        if (refId === undefined) throw invalid('Remove operation requires ref.id');
        return { action: 'destroy', method: 'DELETE', id: refId };
    }
    if (!isObject(data)) throw invalid(`Operation "${op}" requires a data object`);
    if (op === 'add') return { action: 'create', method: 'POST', data };

    const dataId = idOf(data, 'data');
    const id = refId ?? dataId;
    if (id === undefined) throw invalid('Update operation requires ref.id or data.id');
    if (dataId !== undefined && dataId !== id) throw invalid('ref.id and data.id do not match');
    return { action: 'update', method: 'PATCH', id, data: { ...data, id } };
}

/** 스키마의 다른 모델을 가리키는 타입인가. 모르는 이름은 표기 차이(`users`)로 보고 받는다. */
function isOtherModel(rt: CrudRuntime, type: unknown): boolean {
    if (typeof type !== 'string' || type === rt.resourceType) return false;
    return rt.graph.fields(type) !== undefined && !rt.graph.sameModel(type, rt.modelName);
}

/** 이 작업이 개별 요청이었다면 미들웨어와 훅이 보았을 요청. 나머지는 원래 요청을 그대로 비춘다. */
function requestFor(rt: CrudRuntime, req: Request, operation: AtomicOperation): Request {
    const params = { ...req.params };
    delete params[rt.primaryKey];
    if (operation.id !== undefined) params[rt.primaryKey] = operation.id;
    if (operation.relation) params.relationName = operation.relation.name;
    const define = (value: unknown) => ({ value, writable: true, configurable: true });
    return Object.create(req, {
        params: { ...define(params), enumerable: true },
        body: define(operation.data === undefined ? {} : { data: operation.data }),
        method: define(operation.method),
    });
}

/** @returns 미들웨어가 모두 통과시키면 true, 스스로 응답을 끝냈으면 false */
async function passMiddlewares(
    ctx: RouterContext,
    middlewares: MiddlewareHandlerFunction[],
    req: Request,
    res: Response,
): Promise<boolean> {
    for (const middleware of middlewares) {
        const passed = await new Promise<boolean>((resolve, reject) => {
            const finish = (settle: () => void) => {
                res.off('finish', ended);
                res.off('close', ended);
                settle();
            };
            const ended = () => finish(() => resolve(false));
            const next = (error?: unknown) => {
                if (error === undefined || error === null) {
                    finish(() => resolve(!res.writableEnded));
                } else if (error === 'route' || error === 'router') {
                    // 건너뛸 다음 라우트가 없다. 통과로 보면 보호가 풀리므로 실패로 다룬다.
                    finish(() =>
                        reject(
                            new MiddlewareFailure(
                                new Error(`next('${error}') is not supported in /atomic`),
                            ),
                        ),
                    );
                } else {
                    finish(() => reject(new MiddlewareFailure(error)));
                }
            };
            res.once('finish', ended);
            res.once('close', ended);
            Promise.resolve(ctx.wrapMiddleware(middleware)(req, res, next as NextFunction)).then(
                () => {
                    if (res.writableEnded) ended();
                },
                next,
            );
        });
        if (!passed) return false;
    }
    return true;
}

function prepare(
    rt: CrudRuntime,
    req: Request,
    operation: AtomicOperation,
    created: ReadonlySet<string>,
): Promise<PreparedWrite> {
    if (operation.relation) {
        const { name, change } = operation.relation;
        return prepareRelationChange(rt, req, name, change, created);
    }
    if (operation.action === 'create') return prepareCreate(rt, req, undefined, created);
    if (operation.action === 'update') return prepareUpdate(rt, req, undefined, created);
    return prepareDestroy(rt, req, created);
}

/**
 * `POST /atomic` (JSON:API Atomic Operations).
 *
 * 순서: 모든 작업의 모양과 액션 허용 여부 → 작업마다 그 액션의 미들웨어 · 검증 · before 훅 →
 * 한 트랜잭션으로 저장 → 커밋 뒤 after 훅과 응답. 하나라도 막히면 아무것도 저장하지 않는다.
 */
export function atomicHandler(
    rt: CrudRuntime,
    ctx: RouterContext,
    enabledActions: readonly string[],
) {
    const limit = rt.options.maxAtomicOperations ?? DEFAULT_MAX_ATOMIC_OPERATIONS;

    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        let current: number | undefined;
        try {
            rejectFormBody(req);
            const raw = req.body?.['atomic:operations'];
            if (!Array.isArray(raw)) {
                throw invalid('Request must contain an atomic:operations array');
            }
            if (raw.length > limit) {
                throw invalid(`Too many atomic operations: ${raw.length} (maximum: ${limit})`);
            }

            const operations: AtomicOperation[] = [];
            for (const [index, item] of raw.entries()) {
                current = index;
                const operation = parseOperation(item);
                const types = operation.relation
                    ? [item.ref.type]
                    : [item.ref?.type, item.data?.type];
                if (types.some((type) => isOtherModel(rt, type))) {
                    throw invalid(`This endpoint only changes ${rt.resourceType} resources`);
                }
                operations.push(operation);
            }
            for (const [index, { action }] of operations.entries()) {
                current = index;
                if (!enabledActions.includes(action)) {
                    throw new CrudClientError(
                        `Operation is not allowed: ${action} is disabled`,
                        403,
                        ERROR_CODES.OPERATION_NOT_ALLOWED,
                    );
                }
            }

            const prepared: { write: PreparedWrite; req: Request; operation: AtomicOperation }[] =
                [];
            const created = new Set<string>();
            for (const [index, operation] of operations.entries()) {
                current = index;
                const scoped = requestFor(rt, req, operation);
                const middlewares = rt.options.middleware?.[operation.action] ?? [];
                if (!(await passMiddlewares(ctx, middlewares, scoped, res))) return;
                const write = await prepare(rt, scoped, operation, created);
                const { createdId } = write;
                if (createdId !== undefined && createdId !== null)
                    created.add(rt.idText(createdId));
                prepared.push({ write, req: scoped, operation });
            }

            const stored: any[] = [];
            if (prepared.length > 0) {
                try {
                    await rt.client.$transaction(async (tx: any) => {
                        stored.length = 0;
                        for (const [index, { write }] of prepared.entries()) {
                            current = index;
                            stored.push(await write.execute(tx));
                        }
                    });
                } catch (error) {
                    const failed = current === undefined ? undefined : prepared[current];
                    throw failed ? await failed.write.explain(error) : error;
                }
            }

            // 이미 커밋됐다. 한 작업의 훅이 실패해도 나머지 훅은 모두 부른다.
            const saved: SavedWrite[] = [];
            for (const [index, { write }] of prepared.entries()) {
                saved.push(await finishWrite(rt, write, stored[index]));
            }

            const results: { data?: unknown; meta?: unknown }[] = [];
            for (const [index, { req: scoped, operation }] of prepared.entries()) {
                const write = saved[index]!;
                if (operation.action === 'destroy' || operation.relation) {
                    results.push(write.afterFailed ? { meta: AFTER_COMMIT_FAILED } : {});
                    continue;
                }
                const { data, meta } = await savedDocument(rt, scoped, write, async (row) => ({
                    data: await resourceObject(rt, scoped, row),
                }));
                results.push({ data, ...(meta && { meta }) });
            }

            res.setHeader('Content-Type', JSON_API_ATOMIC_CONTENT_TYPE);
            res.status(200).json(
                serialize({
                    'atomic:results': results,
                    jsonapi: { version: JSON_API_VERSION, ext: [JSON_API_ATOMIC_EXT] },
                }),
            );
        } catch (error) {
            if (error instanceof MiddlewareFailure) {
                next(error.error);
                return;
            }
            sendCrudError(res, error, req, current === undefined ? undefined : pointerTo(current));
        }
    };
}
