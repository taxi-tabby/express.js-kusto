import type { Request } from 'express';
import { log } from '@ext/winston';
import { serialize } from '@lib/http/serialization/serializer';
import { DEFAULT_PAGE_SIZE } from '@lib/crud/crudConstants';
import {
    CrudResponseFormatter,
    JsonApiTransformer,
    type CrudQueryParams,
    type JsonApiResource,
    type PageParam,
} from '@lib/crud/crudHelpers';
import { JSON_API_VERSION } from '@lib/crud/jsonApiConstants';
import { applyCrudSerializers, applyPolicySerializers } from '@lib/crud/crudResponseSerializer';
import type { CrudRuntime } from '@lib/crud/crudRuntime';
import type { SavedWrite } from '@lib/crud/crudWrites';

/** 이 라우터의 절대 주소. 모든 링크의 시작점이다. */
export function baseUrlOf(req: Request): string {
    return `${req.protocol}://${req.get('host')}${req.baseUrl}`;
}

/** 사용자 serializer 를 원본 데이터에 적용한다. 응답으로 나가는 모든 행이 여기를 지난다. */
async function sanitize<D>(
    rt: CrudRuntime,
    req: Request,
    data: D,
    includeMerge: boolean = false,
): Promise<D> {
    await rt.hideOutOfScope(req, data);
    if (rt.policy.hasSchema) {
        return applyPolicySerializers(data, rt.policy, req, rt.primaryKey, includeMerge);
    }
    const { rootSerializer, includeSerializers } = rt.policy;
    return applyCrudSerializers(data, rootSerializer, includeSerializers, req, {
        primaryKey: rt.primaryKey,
    });
}

/** 행에서 select 트리에 있는 것만 남긴다. */
function project(value: any, select: Record<string, any>): any {
    if (Array.isArray(value)) return value.map((row) => project(row, select));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([name]) => Object.prototype.hasOwnProperty.call(select, name))
            .map(([name, item]) => {
                const nested = select[name]?.select;
                return [name, nested ? project(item, nested) : item];
            }),
    );
}

async function buildDocument(
    rt: CrudRuntime,
    req: Request,
    rows: any,
    params: CrudQueryParams,
    extra: { links?: any; meta?: any } = {},
) {
    const projection = rt.projection(params);
    const { includeMerge = false } = rt.options;
    const sanitized = await sanitize(rt, req, rows, includeMerge);
    const data = projection ? project(sanitized, projection) : sanitized;
    const baseUrl = baseUrlOf(req);
    const paths = rt.includedPaths(params);
    return JsonApiTransformer.createJsonApiResponse(data, rt.resourceType, {
        primaryKey: rt.primaryKey,
        fields: params.fields,
        baseUrl,
        included:
            paths.length > 0 && !includeMerge
                ? JsonApiTransformer.createIncludedResources(
                      data,
                      paths,
                      params.fields,
                      baseUrl,
                      rt.schema,
                  )
                : undefined,
        includeMerge,
        schema: rt.schema,
        ...extra,
    });
}

/** 단일 리소스 응답 (show/create/update/recover) */
export async function resourceDocument(
    rt: CrudRuntime,
    req: Request,
    row: any,
    operation: string,
    params: CrudQueryParams = {},
): Promise<any> {
    const document = await buildDocument(rt, req, row, params);
    const metadata = CrudResponseFormatter.createPaginationMeta(
        [row],
        1,
        undefined,
        operation,
        params.include,
        params,
    );
    return serialize({ ...document, metadata });
}

/** 저장은 됐지만 그 뒤의 일(after 훅, 응답 만들기)이 실패했다는 표시 */
export const AFTER_COMMIT_FAILED = { afterCommitFailed: true } as const;

/**
 * 저장된 쓰기의 응답. 저장 뒤에 무엇이 실패하든 성공으로 답하고, 훅이나 serializer 가 가릴 필드가
 * 새지 않게 속성 없이 식별자만 싣는다.
 */
export async function savedDocument(
    rt: CrudRuntime,
    req: Request,
    write: SavedWrite,
    render: (row: any) => Promise<any>,
): Promise<any> {
    if (!write.afterFailed) {
        try {
            return await render(write.row);
        } catch (error) {
            log.Error(`CRUD response failed for ${rt.modelName}; the write is already saved`, {
                error,
                id: write.stored?.[rt.primaryKey],
            });
        }
    }
    const data = JsonApiTransformer.transformToResource(write.stored, {
        resourceType: rt.resourceType,
        primaryKey: rt.primaryKey,
        baseUrl: baseUrlOf(req),
        schema: rt.schema,
    });
    return serialize({
        jsonapi: { version: JSON_API_VERSION },
        data: { type: data.type, id: data.id, links: data.links },
        meta: AFTER_COMMIT_FAILED,
    });
}

/** atomic 결과처럼 봉투 없이 리소스 객체만 필요할 때 */
export async function resourceObject(
    rt: CrudRuntime,
    req: Request,
    row: any,
): Promise<JsonApiResource> {
    // `/atomic` 은 컬렉션 바로 아래에 있으므로 baseUrl 이 그대로 컬렉션 주소다.
    return serialize((await buildDocument(rt, req, row, {})).data);
}

function flattenQuery(value: unknown, key: string, out: URLSearchParams): void {
    if (Array.isArray(value) && value.every((item) => typeof item !== 'object')) {
        value.forEach((item) => out.append(key, String(item)));
    } else if (typeof value === 'object' && value !== null) {
        Object.entries(value).forEach(([name, item]) => flattenQuery(item, `${key}[${name}]`, out));
    } else if (value !== undefined && value !== null) {
        out.append(key, String(value));
    }
}

/** 지금 요청과 같은 조건에서 page 만 바꾼 주소 */
function pageUrl(req: Request, page: Record<string, string | number>): string {
    const params = new URLSearchParams();
    Object.entries(req.query).forEach(([key, value]) => {
        if (key !== 'page' && !key.startsWith('page[')) flattenQuery(value, key, params);
    });
    Object.entries(page).forEach(([key, value]) => params.append(`page[${key}]`, String(value)));
    return `${baseUrlOf(req)}?${params.toString()}`;
}

function pageLinks(req: Request, page: PageParam, total: number, nextCursor?: string) {
    if (page.number === undefined && page.cursor !== undefined) {
        const size = page.size ?? DEFAULT_PAGE_SIZE;
        return {
            self: pageUrl(req, { cursor: page.cursor, size }),
            ...(nextCursor !== undefined && { next: pageUrl(req, { cursor: nextCursor, size }) }),
        };
    }
    if (page.number === undefined) {
        const limit = page.limit ?? DEFAULT_PAGE_SIZE;
        const offset = page.offset ?? 0;
        const at = (value: number) => pageUrl(req, { offset: value, limit });
        const lastOffset = Math.max(0, (Math.ceil(total / limit) - 1) * limit);
        return {
            self: at(offset),
            first: at(0),
            last: at(lastOffset),
            ...(offset > 0 && { prev: at(Math.max(0, offset - limit)) }),
            ...(offset + limit < total && { next: at(offset + limit) }),
        };
    }
    const size = page.size ?? DEFAULT_PAGE_SIZE;
    const current = page.number;
    const pages = Math.max(1, Math.ceil(total / size));
    const at = (value: number) => pageUrl(req, { number: value, size });
    return {
        self: at(current),
        first: at(1),
        last: at(pages),
        ...(current > 1 && { prev: at(Math.min(current - 1, pages)) }),
        ...(current < pages && { next: at(current + 1) }),
    };
}

export async function collectionDocument(
    rt: CrudRuntime,
    req: Request,
    rows: any[],
    total: number,
    params: CrudQueryParams,
    nextCursor?: string,
): Promise<any> {
    const page = params.page ?? {};
    const size = page.size ?? page.limit ?? DEFAULT_PAGE_SIZE;
    const current = page.number ?? Math.floor((page.offset ?? 0) / size) + 1;
    const document = await buildDocument(rt, req, rows, params, {
        links: pageLinks(req, page, total, nextCursor),
        meta: {
            timestamp: new Date().toISOString(),
            total,
            count: rows.length,
            page: {
                // 커서 방식에는 쪽 번호가 없다.
                ...(page.cursor === undefined && { current }),
                size,
                total: Math.ceil(total / size),
            },
        },
    });
    const metadata = CrudResponseFormatter.createPaginationMeta(
        rows,
        total,
        page,
        'index',
        params.include,
        params,
        nextCursor,
    );
    return serialize({ ...document, metadata });
}

const relationLinks = (rt: CrudRuntime, req: Request, name: string) => {
    const id = encodeURIComponent(String(req.params[rt.primaryKey]));
    const parent = `${baseUrlOf(req)}/${id}`;
    return { linkage: `${parent}/relationships/${name}`, related: `${parent}/${name}` };
};

/**
 * 부모 행을 루트 응답과 똑같이 거른 뒤 관계를 꺼낸다. 관계만 따로 거르면 루트 serializer 가 뺀
 * 관계나 목록 serializer 가 뺀 행이 이 라우트로 나간다.
 */
async function relationValue(rt: CrudRuntime, req: Request, parent: any, name: string) {
    const row = await sanitize(rt, req, parent);
    if (!row || typeof row !== 'object' || !(name in row)) throw rt.relationNotFound(name);
    return row[name] ?? null;
}

/** `GET /:id/:relation` — 관계로 이어진 리소스 */
export async function relatedDocument(
    rt: CrudRuntime,
    req: Request,
    parent: any,
    name: string,
    params: CrudQueryParams,
): Promise<any> {
    const value = await relationValue(rt, req, parent, name);
    const resources = JsonApiTransformer.createIncludedResources(
        [{ [name]: value }],
        [name],
        params.fields,
        baseUrlOf(req),
        rt.schema,
    );
    return serialize({
        jsonapi: { version: JSON_API_VERSION },
        data: Array.isArray(value) ? resources : (resources[0] ?? null),
        links: { self: relationLinks(rt, req, name).related },
    });
}

/** `GET /:id/relationships/:relation` — 식별자만 */
export async function linkageDocument(
    rt: CrudRuntime,
    req: Request,
    parent: any,
    name: string,
): Promise<any> {
    const value = await relationValue(rt, req, parent, name);
    const resources = JsonApiTransformer.createIncludedResources(
        [{ [name]: value }],
        [name],
        undefined,
        undefined,
        rt.schema,
    ).map(({ type, id }) => ({ type, id }));
    const links = relationLinks(rt, req, name);
    return {
        data: Array.isArray(value) ? resources : (resources[0] ?? null),
        links: { self: links.linkage, related: links.related },
        jsonapi: { version: JSON_API_VERSION },
    };
}
