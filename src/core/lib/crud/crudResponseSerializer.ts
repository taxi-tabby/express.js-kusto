import type { Request } from 'express';
import { applyResponseSerializer, ResponseSerializer } from '@lib/http/serialization/serializer';
import type { CrudFieldPolicy } from '@lib/crud/crudFieldPolicy';

/**
 * CRUD serialize pre-pass: applies user serializers to RAW Prisma data BEFORE JSON:API
 * transformation.
 *
 * Deterministic by design — relation positions are addressed by `?include=` path keys and by the
 * schema's relation targets (`CrudFieldPolicy.serializersFor`), never by data-shape inference.
 * Without a schema only the exact path keys apply (`applyCrudSerializers`). Operating on
 * raw data (before attributes/relationships/included split) makes both includeMerge modes
 * behave identically. The identity key the JSON:API transformer uses (the configured primaryKey,
 * else id/uuid/_id) is always preserved so JSON:API resources keep a valid id.
 */

/** Identity keys the JSON:API transformer falls back to, in precedence order (see crudHelpers transformToResource). */
const IDENTITY_FALLBACK_KEYS = ['id', 'uuid', '_id'];

/** The single identity key the transformer will use for `node`, given the configured primaryKey. */
function identityKeyFor(node: Record<string, unknown>, primaryKey: string): string | undefined {
    for (const k of [primaryKey, ...IDENTITY_FALLBACK_KEYS]) if (k in node) return k;
    return undefined;
}

/**
 * Apply `sz` to a node (single object or array of objects) via the shared ResponseSerializer
 * engine, then restore the identity key if the serializer dropped it. A JSON:API resource MUST
 * have an id, so pick/omit/function output can never strip identity.
 */
async function applyWithIdPreserved(
    node: unknown,
    sz: ResponseSerializer<any>,
    req: Request,
    primaryKey: string,
    /** 행마다 지켜야 하는 필드. 없으면(스키마를 모르면) 모양으로 정한다. */
    keysOf?: (row: Record<string, unknown>) => readonly string[],
): Promise<unknown> {
    const filtered = await applyResponseSerializer(node, sz, req);
    const restore = (orig: any, filt: any) => {
        if (!(
            filt &&
            typeof filt === 'object' &&
            !Array.isArray(filt) &&
            orig &&
            typeof orig === 'object'
        )) {
            return filt;
        }
        const keys = keysOf ? keysOf(orig) : [identityKeyFor(orig, primaryKey) ?? primaryKey];
        const missing = keys.filter((k) => k in orig && !(k in filt));
        if (missing.length === 0) return filt;
        const target = Object.isFrozen(filt) ? { ...filt } : filt;
        for (const key of missing) target[key] = orig[key];
        return target;
    };
    if (Array.isArray(node) && Array.isArray(filtered)) {
        // A function that dropped rows breaks the index correspondence — never guess another row's id.
        if (filtered.length !== node.length) return filtered;
        return filtered.map((f, i) => restore((node as any[])[i], f));
    }
    return restore(node, filtered);
}

/**
 * Walk `record` along `segments` and apply `sz` to the leaf relation node(s). Intermediate
 * nodes may be arrays (e.g. posts[].author) — recurse per element. A missing node is a no-op
 * (the relation was not loaded for this request). Container references are mutated in place
 * (request-local Prisma data); leaf objects are replaced with filtered copies.
 */
async function applyAtPath(
    record: any,
    segments: string[],
    sz: ResponseSerializer<any>,
    req: Request,
): Promise<any> {
    if (record === null || record === undefined || typeof record !== 'object') return record;
    const [head, ...rest] = segments;
    // include 경로는 비어 있지 않다(빈 세그먼트 배열은 호출되지 않음) — 타입 좁히기용 가드.
    if (head === undefined) return record;
    const child = record[head];
    if (child === null || child === undefined) return record; // relation not loaded → no-op
    if (rest.length === 0) {
        // Use 'id' as the primaryKey for included relation nodes so the fallback
        // candidates (id/uuid/_id) are searched in the standard precedence order.
        record[head] = await applyWithIdPreserved(child, sz, req, 'id');
        return record;
    }
    if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i++) {
            child[i] = await applyAtPath(child[i], rest, sz, req);
        }
    } else {
        record[head] = await applyAtPath(child, rest, sz, req);
    }
    return record;
}

/**
 * Apply user CRUD serializers to raw data. No-op (returns the input unchanged) when neither
 * serializer is configured.
 *
 * @param data            single record or array of records (Prisma result)
 * @param rootSerializer  applied to each top-level record (keys = primary model fields)
 * @param includeSerializers  map of `?include=` path → serializer for that relation node
 * @param req             passed to function-form serializers
 * @param opts.primaryKey identity field of the root model
 *
 * @remarks Mutates relation nodes in-place on the input `data` (request-local Prisma result).
 *          Callers must use the returned value and not reuse the original `data` reference afterward.
 */
export async function applyCrudSerializers<D>(
    data: D,
    rootSerializer: ResponseSerializer<any> | undefined,
    includeSerializers: Record<string, ResponseSerializer<any>> | undefined,
    req: Request,
    opts: { primaryKey: string },
): Promise<D> {
    const includeEntries = includeSerializers ? Object.entries(includeSerializers) : [];
    if (!rootSerializer && includeEntries.length === 0) {
        return data; // nothing configured → passthrough (same reference)
    }
    // Parents before children: a parent pick that drops a relation makes the child path a no-op.
    includeEntries.sort((a, b) => a[0].split('.').length - b[0].split('.').length);

    const records: any[] = Array.isArray(data) ? data : [data];
    const out: any[] = [];
    for (const record of records) {
        if (record === null || record === undefined || typeof record !== 'object') {
            out.push(record);
            continue;
        }
        let working = record;
        // 1) relations first, so a root pick/omit shallow-copy carries already-filtered nested refs
        for (const [path, sz] of includeEntries) {
            working = await applyAtPath(working, path.split('.'), sz, req);
        }
        // 2) root
        if (rootSerializer) {
            working = await applyWithIdPreserved(working, rootSerializer, req, opts.primaryKey);
        }
        out.push(working);
    }
    return (Array.isArray(data) ? out : out[0]) as D;
}

/**
 * Schema-aware variant: walks every loaded relation and applies whatever the field policy says
 * protects that position, so a model hidden behind one `serializeIncludes` path stays hidden when
 * the client reaches it through another path (`comments.author`, or back to the root model).
 *
 * @param includeMerge  whether relations are merged into attributes (then they carry no JSON:API id)
 * @param path  `''` for the root resource, otherwise the relation path of `data` from the root
 */
export async function applyPolicySerializers<D>(
    data: D,
    policy: CrudFieldPolicy,
    req: Request,
    primaryKey: string,
    /** 관계를 attributes 에 합치는가. 합쳐진 객체에는 JSON:API id 가 없다. */
    includeMerge: boolean = false,
    path: string = '',
): Promise<D> {
    if (data === null || typeof data !== 'object') return data;

    const { graph } = policy;
    const modelName = policy.modelAt(path);
    const isList = Array.isArray(data);
    let rows: any[] = [];
    for (const row of isList ? data : [data]) {
        if (row === null || typeof row !== 'object') {
            rows.push(row);
            continue;
        }
        const copy: Record<string, unknown> = { ...row };
        for (const [name, value] of Object.entries(copy)) {
            if (value === null || typeof value !== 'object') continue;
            if (!modelName || !graph.relation(modelName, name)) continue;
            const childPath = path ? `${path}.${name}` : name;
            copy[name] = await applyPolicySerializers(
                value,
                policy,
                req,
                primaryKey,
                includeMerge,
                childPath,
            );
        }
        rows.push(copy);
    }

    // `primaryKey` 가 id 인 모델이면 스키마의 키는 감출 수 있는 필드다. 그 값이 빈 행만 스키마의 키로 대신한다.
    const isKeyedRoot = modelName !== undefined && policy.isKeyedRoot(modelName);
    const schemaKeys = modelName ? graph.primaryKeys(modelName) : [];
    const identityOf = (row: Record<string, unknown>): readonly string[] => {
        if (!isKeyedRoot) return schemaKeys;
        if (includeMerge && path !== '' && !schemaKeys.includes(primaryKey)) return [];
        return row[primaryKey] === null ? [primaryKey, ...schemaKeys] : [primaryKey];
    };
    const keysOf = schemaKeys.length > 0 || isKeyedRoot ? identityOf : undefined;
    for (const { serializer, takesList } of policy.serializersFor(path)) {
        if (takesList) {
            const list = await applyWithIdPreserved(rows, serializer, req, primaryKey, keysOf);
            // 배열이 아닌 것을 돌려주면 행으로 나눌 수 없다. 거르지 않은 행을 내보내지 않는다.
            rows = Array.isArray(list) ? list : [];
            continue;
        }
        const next: any[] = [];
        for (const row of rows) {
            next.push(await applyWithIdPreserved(row, serializer, req, primaryKey, keysOf));
        }
        rows = next;
    }
    return (isList ? rows : rows[0]) as D;
}
