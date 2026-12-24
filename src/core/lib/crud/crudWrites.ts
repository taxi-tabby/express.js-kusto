import { isDeepStrictEqual } from 'util';
import type { Request } from 'express';
import { Validator } from '@lib/http/validation/validator';
import { ERROR_CODES } from '@lib/http/errors/errorCodes';
import { CrudClientError } from '@lib/crud/crudClientError';
import { CrudValidationError } from '@lib/crud/crudErrorResponse';
import type { CrudRuntime, Where } from '@lib/crud/crudRuntime';
import { DEFAULT_PRIMARY_KEY } from '@lib/crud/crudConstants';
import { getSmartPrimaryKeyParser } from '@lib/crud/primaryKeyParsers';

/** 관계를 어떻게 바꿀지. 리소스 문서의 update 는 언제나 `replace` 다. */
export type RelationChange = 'add' | 'replace' | 'remove';

/**
 * 검사와 before 훅까지 끝난 쓰기 하나.
 *
 * 준비와 실행을 나눈 까닭: `/atomic` 은 모든 작업의 미들웨어 · 검증 · before 훅이 통과한 뒤에
 * 한 트랜잭션으로 저장하고, after 훅은 커밋된 뒤에만 부른다. 개별 라우트도 같은 함수를 쓰므로
 * 두 입구의 보호가 어긋날 수 없다.
 */
export interface PreparedWrite {
    /** 만들 행의 id. DB 가 정하는 값이면 undefined. */
    readonly createdId?: unknown;
    /** 여러 문장으로 나뉘어 트랜잭션이 필요한가 */
    readonly needsTransaction: boolean;
    execute(tx: any): Promise<any>;
    /** 실행 오류를 응답할 오류로 바꾼다. 트랜잭션이 끝난 뒤에 부른다. */
    explain(error: unknown): Promise<unknown>;
    /** after 훅. 훅이 값을 돌려주면 그것이 응답할 결과다. */
    after(result: any): Promise<any>;
}

/*
 * `prepare*` 의 `created`: `/atomic` 의 앞선 작업들이 만드는 id. 있으면 앞선 작업에 달린 검사를 저장할
 * 때로 미룬다. 개별 라우트면 undefined.
 */

/** 준비된 쓰기 하나를 실행한다 (개별 라우트용). */
export async function runWrite(rt: CrudRuntime, write: PreparedWrite): Promise<any> {
    let result: any;
    try {
        result = write.needsTransaction
            ? await rt.client.$transaction((tx: any) => write.execute(tx))
            : await write.execute(rt.client);
    } catch (error) {
        throw await write.explain(error);
    }
    return write.after(result);
}

const isObject = (value: unknown): value is Record<string, any> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isSet = (value: unknown): boolean => value !== undefined && value !== null;

const badRequest = (message: string, code: string, pointer: string): CrudClientError =>
    new CrudClientError(message, 400, code, { pointer });

/** 리소스 객체의 모양을 검사한다. */
export function assertResource(data: unknown, urlId?: string): asserts data is Record<string, any> {
    if (!isObject(data)) {
        throw badRequest('Resource must be an object', 'INVALID_RESOURCE_STRUCTURE', '/data');
    }
    if (data.type !== undefined && (typeof data.type !== 'string' || data.type === '')) {
        throw badRequest(
            'Resource type must be a non-empty string',
            'INVALID_RESOURCE_STRUCTURE',
            '/data/type',
        );
    }
    const { id } = data;
    if (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number') {
        throw badRequest('Resource id must be a string', 'INVALID_RESOURCE_STRUCTURE', '/data/id');
    }
    if (urlId !== undefined) {
        if (id === undefined || id === null || id === '') {
            throw badRequest(
                'Resource must have an id field for updates',
                'MISSING_RESOURCE_ID',
                '/data/id',
            );
        }
        if (String(id) !== urlId) {
            throw badRequest(
                `Resource id "${id}" does not match URL id "${urlId}"`,
                'ID_MISMATCH',
                '/data/id',
            );
        }
    }
    if (data.attributes !== undefined && data.attributes !== null && !isObject(data.attributes)) {
        throw badRequest(
            'Resource attributes must be an object',
            'INVALID_ATTRIBUTES',
            '/data/attributes',
        );
    }
    if (
        data.relationships !== undefined &&
        data.relationships !== null &&
        !isObject(data.relationships)
    ) {
        throw badRequest(
            'Resource relationships must be an object',
            'INVALID_RELATIONSHIPS',
            '/data/relationships',
        );
    }
}

/**
 * `options.validation[action]` 을 적용한다.
 * body 스키마에 최상위 `data` 가 있으면 요청 문서 전체를, 없으면 `data.attributes` 를 검사한다.
 */
export function validateRequest(rt: CrudRuntime, action: string, req: Request): void {
    const config = rt.options.validation?.[action];
    if (!config) return;
    const failures: CrudValidationError['failures'] = [];
    const validated: Record<string, any> = {};
    const check = (
        part: 'body' | 'query' | 'params',
        value: unknown,
        sourceOf: (field: string) => { pointer?: string; parameter?: string },
    ) => {
        const schema = config[part];
        if (!schema) return;
        const result = Validator.validate(value, schema);
        if (result.isValid) validated[part] = result.data;
        else
            result.errors.forEach((error) =>
                failures.push({ error, source: sourceOf(error.field) }),
            );
    };
    const pointer = (field: string) => field.replace(/\[(\d+)\]/g, '.$1').replace(/\./g, '/');

    const wholeDocument = action === 'recover' || (config.body && 'data' in config.body);
    check('body', (wholeDocument ? req.body : req.body?.data?.attributes) ?? {}, (field) => ({
        pointer: `${wholeDocument ? '' : '/data/attributes'}/${pointer(field)}`,
    }));
    check('query', req.query, (parameter) => ({ parameter }));
    check('params', req.params, (parameter) => ({ parameter }));

    if (failures.length > 0) throw new CrudValidationError(failures);
    (req as any).validatedData = validated;
}

/** 스키마를 읽지 못했을 때 Prisma 중첩 쓰기로 보이는 객체를 알아보는 키 */
const NESTED_WRITE_KEYS = [
    'create',
    'createMany',
    'connect',
    'connectOrCreate',
    'disconnect',
    'set',
    'update',
    'updateMany',
    'upsert',
    'delete',
    'deleteMany',
    'increment',
    'decrement',
    'multiply',
    'divide',
    'push',
];

function assertAllowed(rt: CrudRuntime, name: string, pointer: string): void {
    // JSON.parse 는 이 이름을 평범한 키로 만들지만, 대입하면 data 의 프로토타입이 바뀐다.
    if (name === '__proto__') {
        throw badRequest(`"${name}" cannot be set`, 'INVALID_ATTRIBUTES', pointer);
    }
    const { allowedAttributes } = rt.options;
    if (allowedAttributes && !allowedAttributes.includes(name)) {
        throw badRequest(`"${name}" cannot be set`, 'INVALID_ATTRIBUTES', pointer);
    }
}

/**
 * 클라이언트가 보낸 attributes 를 저장할 값으로 옮긴다.
 * 그대로 Prisma 에 넘기면 객체 값이 중첩 쓰기(`author: { update: … }`)로 실행되므로,
 * 관계 이름과 스칼라 자리의 객체를 여기서 거부한다. 훅이 만든 값은 서버의 것이라 검사하지 않는다.
 */
function clientAttributes(rt: CrudRuntime, attributes: Record<string, any>, id?: unknown) {
    const data: Record<string, any> = {};
    for (const [name, value] of Object.entries(attributes)) {
        const pointer = `/data/attributes/${name}`;
        const reject = (reason: string) =>
            badRequest(`Attribute "${name}" ${reason}`, 'INVALID_ATTRIBUTES', pointer);

        if (id !== undefined && name === rt.primaryKey) {
            if (String(value) !== String(id)) throw reject('cannot be changed');
            continue;
        }
        if (name === rt.softDeleteField) {
            if (value !== null) throw reject('cannot be set');
            continue;
        }
        assertAllowed(rt, name, pointer);

        const field = rt.graph.field(rt.modelName, name);
        if (field?.kind === 'object') throw reject('is a relationship; use "relationships"');
        if (field && field.type !== 'Json') {
            const items = field.isList && Array.isArray(value) ? value : [value];
            if (items.some((item) => typeof item === 'object' && item !== null)) {
                throw reject(field.isList ? 'must be a list of values' : 'must be a single value');
            }
        }
        if (!rt.policy.hasSchema && isObject(value)) {
            if (Object.keys(value).some((key) => NESTED_WRITE_KEYS.includes(key))) {
                throw reject('must be a single value');
            }
        }
        data[name] = value;
    }
    return data;
}

/** 관계 하나를 바꾸는 Prisma 조각과, 소프트 삭제로 옮길 수 있게 남겨 둔 대상 키 */
interface RelationWrite {
    value: Record<string, any>;
    /** 요청이 지목한 (잇거나 뺄) 대상의 키 */
    targets?: unknown[];
    /** 목록 전체 교체일 때 새 목록의 키 */
    replacedWith?: unknown[];
}

/** 이을 행의 참조되는 열이 비어 있다. Prisma 는 말없이 null 을 저장한다. */
const notLinkable = (name: string): CrudClientError =>
    invalidRelationship(
        `Relationship "${name}" cannot be linked because a referenced value is empty`,
        name,
    );

const invalidRelationship = (message: string, name: string): CrudClientError =>
    new CrudClientError(message, 422, ERROR_CODES.INVALID_RELATIONSHIP, {
        pointer: `/data/relationships/${name}`,
    });

function relationWrite(
    rt: CrudRuntime,
    name: string,
    linkage: unknown,
    change: RelationChange,
): RelationWrite | undefined {
    const relation = rt.graph.relation(rt.modelName, name);
    if (rt.policy.hasSchema && !relation) {
        throw invalidRelationship(`Unknown relationship "${name}"`, name);
    }
    const isList = relation ? relation.isList : Array.isArray(linkage);

    if (linkage === null) {
        if (change === 'add') return undefined;
        if (isList) throw invalidRelationship(`Relationship "${name}" must be a list`, name);
        if (relation && !relation.isNullable) {
            throw invalidRelationship(`Relationship "${name}" is required`, name);
        }
        return { value: { disconnect: true } };
    }
    if (Array.isArray(linkage) && !isList) {
        throw invalidRelationship(`Relationship "${name}" accepts a single resource`, name);
    }
    if (relation?.isList && !Array.isArray(linkage) && change === 'replace') {
        throw invalidRelationship(`Relationship "${name}" must be a list`, name);
    }

    const key = relation ? rt.linkKey(relation.type) : DEFAULT_PRIMARY_KEY;
    if (key === undefined) {
        throw invalidRelationship(`Relationship "${name}" cannot be linked by id`, name);
    }
    const isSelf = relation !== undefined && rt.graph.sameModel(relation.type, rt.modelName);
    const parse = isSelf
        ? (id: string) => rt.parseId(id)
        : getSmartPrimaryKeyParser(key, relation && rt.graph.field(relation.type, key));
    const items = Array.isArray(linkage) ? linkage : [linkage];
    const ids = items.map((item) => {
        const invalid = (reason: string) =>
            invalidRelationship(
                `Invalid relationship data: ${reason} in ${name}. JSON:API requires resource identifier objects to have both type and id.`,
                name,
            );
        if (!isObject(item)) throw invalid('not an object');
        if (typeof item.type !== 'string' || item.type === '') throw invalid('missing type');
        const { id } = item;
        if ((typeof id !== 'string' && typeof id !== 'number') || id === '') {
            throw invalid('missing id');
        }
        try {
            return parse(String(id));
        } catch {
            throw invalid('malformed id');
        }
    });
    const refs = ids.map((id) => ({ [key]: id }));

    if (change === 'remove') {
        return { value: { disconnect: isList ? refs : refs[0] }, targets: ids };
    }
    if (change === 'replace' && isList)
        return { value: { set: refs }, targets: ids, replacedWith: ids };
    return { value: { connect: isList ? refs : refs[0] }, targets: ids };
}

/** 이 모델의 행이 가진 외래 키 필드들. 관계가 외래 키를 갖지 않으면 빈 배열. */
const ownedKeys = (rt: CrudRuntime, name: string, modelName: string = rt.modelName): string[] =>
    rt.graph.relation(modelName, name)?.relation?.fields ?? [];

/** 이 관계의 외래 키 중 같은 모델의 다른 관계도 함께 쓰는 것 */
function sharedKeys(rt: CrudRuntime, name: string, modelName: string = rt.modelName): string[] {
    const others = [...(rt.graph.fields(modelName)?.keys() ?? [])]
        .filter((other) => other !== name)
        .flatMap((other) => ownedKeys(rt, other, modelName));
    return ownedKeys(rt, name, modelName).filter((key) => others.includes(key));
}

/** 같은 외래 키를 속성과 관계로 다르게 보냈으면 어느 쪽이 뜻인지 알 수 없다. */
function assertSameTarget(
    name: string,
    attributes: Record<string, any>,
    foreignKey: Record<string, any>,
): void {
    for (const [key, value] of Object.entries(foreignKey)) {
        if (attributes[key] === undefined || String(attributes[key]) === String(value)) continue;
        throw invalidRelationship(
            `Relationship "${name}" does not match the value given for "${key}"`,
            name,
        );
    }
}

/**
 * 관계를 비울 때 null 이 되는 외래 키. 복합 키는 한 열만 비어도 끊기므로, 필수 열과 다른 관계가 함께
 * 쓰는 열은 둔다 (남는 열이 없으면 함께 쓰는 열이라도 비운다).
 */
function clearedKeys(
    rt: CrudRuntime,
    name: string,
    modelName: string = rt.modelName,
): Record<string, null> {
    const optional = ownedKeys(rt, name, modelName).filter(
        (key) => rt.graph.field(modelName, key)?.isNullable === true,
    );
    const shared = sharedKeys(rt, name, modelName);
    const own = optional.filter((key) => !shared.includes(key));
    return Object.fromEntries((own.length > 0 ? own : optional).map((key) => [key, null] as const));
}

/**
 * 엔진이 만든 관계 쓰기를 외래 키로 바꿔야 하는가. Prisma 는 한 번의 쓰기에 외래 키 필드와, 외래 키를
 * 이 행이 갖는 관계의 쓰기를 섞어 받지 않는다. 또 `disconnect` 는 나눠 쓰는 열까지 모두 비우고,
 * `connect` 는 다른 관계와 나눠 쓰는 열이나 대상의 빈 값을 확인하지 않는다.
 */
function needsForeignKeys(
    rt: CrudRuntime,
    data: Record<string, any>,
    writes: ReadonlyMap<string, RelationWrite>,
): boolean {
    const owning = [...writes].filter(
        ([name, { value }]) => data[name] === value && ownedKeys(rt, name).length > 0,
    );
    if (owning.length === 0) return false;
    const names = [...(rt.graph.fields(rt.modelName)?.keys() ?? [])];
    if (names.some((name) => ownedKeys(rt, name).some((key) => data[key] !== undefined))) {
        return true;
    }
    const clearsPart = owning.some(([name, { value }]) => {
        const cleared = Object.keys(clearedKeys(rt, name)).length;
        return value.disconnect && cleared < ownedKeys(rt, name).length;
    });
    if (clearsPart) return true;
    // 훅이 직접 적은 중첩 쓰기는 외래 키 필드와 섞을 수 없으므로 모두 Prisma 에 맡긴다.
    const nestedByHook = names.some(
        (name) =>
            isObject(data[name]) &&
            data[name] !== writes.get(name)?.value &&
            ownedKeys(rt, name).length > 0,
    );
    if (nestedByHook) return false;
    return owning.some(([name]) => {
        const relation = rt.graph.relation(rt.modelName, name);
        const references = relation?.relation?.references ?? [];
        return (
            sharedKeys(rt, name).length > 0 ||
            references.some((key) => rt.graph.field(relation?.type ?? '', key)?.isNullable)
        );
    });
}

/**
 * 엔진이 만든 단일 관계를 대상 행을 읽어 외래 키로 바꾼다({@link needsForeignKeys} 일 때만).
 * 결과는 `connect` 와 같다: 없는 대상은 404, 1:1 이면 이미 이어진 행에서 떼어 온다.
 * 외래 키 전체를 훅이 정했다면 그 값이 이긴다. 일부만 정했는데 대상과 다르면 섞지 않고 거부한다 —
 * 아무도 말하지 않은 (범위 밖일 수도 있는) 행을 가리키게 된다. 훅이 직접 적은 중첩 쓰기는 두고 간다.
 *
 * @param attributes 훅을 거치기 전의 클라이언트 속성
 * @param id 수정이면 그 행, 생성이면 undefined
 */
async function unifyForeignKeys(
    rt: CrudRuntime,
    tx: any,
    data: Record<string, any>,
    writes: ReadonlyMap<string, RelationWrite>,
    attributes: Record<string, any>,
    id?: unknown,
): Promise<Record<string, any>> {
    if (!needsForeignKeys(rt, data, writes)) return data;
    const unified = { ...data };
    const linked: Record<string, any> = {};
    for (const [name, { value }] of writes) {
        const relation = rt.graph.relation(rt.modelName, name);
        const keys = ownedKeys(rt, name);
        if (!relation || keys.length === 0 || data[name] !== value) continue;
        delete unified[name];

        const isLinkedTo = (target: Record<string, any>): Promise<any> =>
            tx[rt.modelName].findFirst({ where: rt.whereId(id, { [name]: { is: target } }) });
        let foreignKey: Record<string, any> = clearedKeys(rt, name);
        if (value.connect) {
            const target = await tx[relation.type].findFirst({ where: value.connect });
            if (!target) {
                throw new CrudClientError(
                    `Relationship "${name}" refers to an unknown resource`,
                    404,
                    ERROR_CODES.NOT_FOUND,
                    { pointer: `/data/relationships/${name}` },
                );
            }
            const { references = [] } = relation.relation ?? {};
            foreignKey = Object.fromEntries(
                keys.map((key, index) => [key, target[references[index] ?? '']] as const),
            );
        } else if (isObject(value.disconnect) && !(await isLinkedTo(value.disconnect))) {
            // 떼어낼 대상을 적었으면, 지금 그 대상과 이어져 있을 때만 뗀다.
            continue;
        }
        assertSameTarget(name, attributes, foreignKey);
        assertSameTarget(name, linked, foreignKey);

        const columns = Object.keys(foreignKey);
        const byHook = columns.filter(
            (key) => data[key] !== undefined && data[key] !== attributes[key],
        );
        if (byHook.length === columns.length) continue;
        if (Object.values(foreignKey).some((part) => part === null) && value.connect) {
            throw notLinkable(name);
        }
        if (!value.connect) byHook.forEach((key) => delete foreignKey[key]);
        else if (byHook.some((key) => String(data[key]) !== String(foreignKey[key]))) {
            throw invalidRelationship(`Relationship "${name}" refers to an unknown resource`, name);
        }
        if (value.connect && rt.graph.opposite(rt.modelName, name)?.isList === false) {
            const cleared = clearedKeys(rt, name);
            const isHolder = id !== undefined && (await isLinkedTo(value.connect));
            if (Object.keys(cleared).length > 0 && !isHolder) {
                await tx[rt.modelName].updateMany({
                    where: { [name]: { is: value.connect } },
                    data: cleared,
                });
            }
        }
        Object.assign(unified, foreignKey);
        Object.assign(linked, foreignKey);
    }
    return unified;
}

/**
 * 같은 모델을 가리키는 관계(부모 · 자식 등)로 `scope` 밖의 행을 끌어오거나 떼어내지 못하게 한다.
 * 없는 대상도 똑같이 거부한다 — 응답이 다르면 범위 밖 행의 존재를 알려 준다.
 *
 * 저장하는 트랜잭션에서 언제나 부르고, 개별 라우트는 훅이 돌기 전에도 부른다. `/atomic` 은 미리 보지
 * 않는다: 앞선 작업이 만들 대상일 수 있고, 그 경우만 통과시키면 어느 작업의 오류가 먼저 나오는지로
 * 존재가 드러난다. 확인을 통과한 행이 그 뒤에 범위를 벗어나는 것은 이은 다음에 옮긴 것과 같다.
 */
async function assertTargetsInScope(
    rt: CrudRuntime,
    client: any,
    name: string,
    write: RelationWrite,
    scope: Where | undefined,
    id?: unknown,
): Promise<void> {
    const relation = rt.graph.relation(rt.modelName, name);
    if (!scope || !relation) return;
    const count = (where: Where): Promise<number> => client[rt.modelName].count({ where });
    const unknown = () =>
        invalidRelationship(`Relationship "${name}" refers to an unknown resource`, name);

    if (write.targets?.length && rt.graph.sameModel(relation.type, rt.modelName)) {
        const targets = { [rt.primaryKey]: { in: write.targets } };
        const reachable = await count({ AND: [targets, scope] });
        if (reachable < new Set(write.targets).size) throw unknown();
    }
    for (const holder of currentHolders(rt, name, write, id)) {
        if ((await count(holder)) > (await count({ AND: [holder, scope] }))) throw unknown();
    }
}

/**
 * 관계를 이으면 Prisma 가 말없이 떼어내는, 지금 그 자리를 차지한 이 모델의 행.
 * 대상이 하나의 행에만 속할 수 있으면 지금 대상을 가진 행이고, 1:1 자기 관계의 외래 키가 반대편에
 * 있으면 이 행을 가리키는 행이다. 같은 모델의 대상이 외래 키를 가지면 바뀌는 것은 대상뿐이고,
 * 대상은 이미 `scope` 로 확인했다.
 */
function currentHolders(
    rt: CrudRuntime,
    name: string,
    { value, targets = [] }: RelationWrite,
    id: unknown,
): Where[] {
    const relation = rt.graph.relation(rt.modelName, name);
    const opposite = rt.graph.opposite(rt.modelName, name);
    const key = relation && rt.linkKey(relation.type);
    if (!relation || !opposite || opposite.isList || !key) return [];
    if (value.disconnect || targets.length === 0) return [];
    if (ownedKeys(rt, name).length > 0 || !rt.graph.sameModel(relation.type, rt.modelName)) {
        const target = { [key]: { in: targets } };
        return [{ [name]: { [relation.isList ? 'some' : 'is']: target } }];
    }
    if (relation.isList || id === undefined) return [];
    return [{ [opposite.name]: { is: rt.whereId(id) } }];
}

/** 목록에 없는 행. SQL 의 NOT IN 은 NULL 인 행을 고르지 않는데 `primaryKey` 옵션의 필드는 비어 있을 수 있다. */
const notListed = (rt: CrudRuntime, modelName: string, key: string, ids: unknown[]): Where =>
    rt.graph.field(modelName, key)?.isNullable
        ? { OR: [{ [key]: null }, { [key]: { notIn: ids } }] }
        : { [key]: { notIn: ids } };

/** 한 번에 고칠 행 수. DB 마다 문장 하나에 담을 수 있는 값의 수가 다르다. */
const UPDATE_BATCH = 200;

/**
 * `where` 에 지금 맞는 행을 고르고, 그 행들을 고칠 함수를 돌려준다. `scope` 는 요청을 처리하기 전의
 * 값으로 판단해야 한다: 이 요청이 저장하는 값 때문에 비로소 보이게 된 행은 요청자가 뺀 것이 아니다.
 */
async function chooseRows(
    rt: CrudRuntime,
    tx: any,
    modelName: string,
    where: Where,
    scope: Where | undefined,
): Promise<(data: Record<string, any>) => Promise<void>> {
    const model = tx[modelName];
    if (!scope) {
        return async (data) => {
            await model.updateMany({ where, data });
        };
    }
    // `primaryKey` 옵션의 필드는 비어 있을 수 있으므로 되도록 스키마의 키로 가리킨다.
    const schemaKeys = rt.graph.primaryKeys(modelName);
    const keys = schemaKeys.length > 0 ? schemaKeys : [rt.primaryKey];
    const [key = rt.primaryKey] = keys;
    const rows: any[] = await model.findMany({
        where: { AND: [where, scope] },
        select: Object.fromEntries(keys.map((name) => [name, true] as const)),
    });
    return async (data) => {
        for (let start = 0; start < rows.length; start += UPDATE_BATCH) {
            const batch = rows.slice(start, start + UPDATE_BATCH);
            const chosen =
                keys.length === 1 ? { [key]: { in: batch.map((row) => row[key]) } } : { OR: batch };
            await model.updateMany({ where: chosen, data });
        }
    };
}

/** 관계 하나를 Prisma 의 `set`·`disconnect` 대신 엔진이 떼어낸다. `value` 는 이어서 저장할 조각이다. */
interface Detach {
    task: Task;
    value: Record<string, any> | undefined;
}

/**
 * 외래 키를 가진 자식을 떼어내는 쓰기. Prisma 에 맡기면 나눠 쓰는 열까지 비우거나(복합 키),
 * 모르는 id 와 보이지 않는 행도 말없이 떼어내거나(같은 모델), 이어진 것이 없어도 실패한다(1:1).
 * 이 세 경우가 아니면 undefined.
 *
 * `scope` 밖의 행은 요청자가 뺀 것이 아니라 모르는 것이므로 이어진 채로 둔다.
 */
function detachChildren(
    rt: CrudRuntime,
    id: unknown,
    name: string,
    { value, targets = [], replacedWith }: RelationWrite,
    scope: Where | undefined,
): Detach | undefined {
    const relation = rt.graph.relation(rt.modelName, name);
    const opposite = rt.graph.opposite(rt.modelName, name);
    const key = relation && rt.linkKey(relation.type);
    if (!relation || !opposite || !key) return undefined;
    const { type } = relation;
    const owned = ownedKeys(rt, opposite.name, type);
    if (owned.length === 0) return undefined;

    const within = rt.graph.sameModel(type, rt.modelName) ? scope : undefined;
    const cleared = clearedKeys(rt, opposite.name, type);
    const clearsPart = owned.length > 1 && Object.keys(cleared).length < owned.length;
    const clearsOne = !relation.isList && value.disconnect;
    const replacesSelf = replacedWith && hasUnseenRows(rt, type, scope);
    if (!clearsPart && !clearsOne && !replacesSelf) return undefined;
    if (value.connect && relation.isList) return undefined;

    const chosen: Where[] =
        value.disconnect === true
            ? []
            : [value.disconnect ? { [key]: { in: targets } } : notListed(rt, type, key, targets)];
    const where = { [opposite.name]: { is: rt.whereId(id) }, AND: chosen };
    return {
        async task(tx) {
            if (Object.keys(cleared).length > 0) {
                const change = await chooseRows(rt, tx, type, where, within);
                return () => change(cleared);
            }
            if (
                (await tx[type].count({ where: { AND: [where, ...(within ? [within] : [])] } })) > 0
            ) {
                throw new CrudClientError(
                    `Relationship "${name}" cannot be removed because the related resource requires it`,
                    422,
                    ERROR_CODES.RELATIONSHIP_VIOLATION,
                    { pointer: `/data/relationships/${name}` },
                );
            }
            return undefined;
        },
        value: replacedWith ? { connect: value.set } : value.connect ? value : undefined,
    };
}

/** 같은 모델의 목록에 요청자가 모르는 행이 있을 수 있는가: `scope` 밖이거나, `primaryKey` 가 비어 있거나 */
const hasUnseenRows = (rt: CrudRuntime, modelName: string, scope: Where | undefined): boolean =>
    rt.graph.sameModel(modelName, rt.modelName) &&
    (scope !== undefined || rt.graph.field(rt.modelName, rt.primaryKey)?.isNullable === true);

/**
 * 같은 모델의 다대다 목록을 바꾸는 Prisma 조각. `set` 은 요청에 없는 행을 모두 떼어내므로, 저장과 같은
 * 트랜잭션에서 볼 수 있는 행만 읽어 떼어낸다. 뺄 행은 DB 가 고른다 —
 * 파서가 만든 값과 드라이버가 준 값은 같은 키라도 타입이나 표기가 다를 수 있다.
 */
async function replaceVisible(
    rt: CrudRuntime,
    tx: any,
    id: unknown,
    name: string,
    ids: unknown[],
    scope: Where = {},
): Promise<Record<string, any>> {
    const { primaryKey, modelName } = rt;
    // `primaryKey` 옵션의 필드는 비어 있을 수 있으므로, 떼어낼 행은 되도록 스키마의 키로 가리킨다.
    const schemaKeys = rt.graph.primaryKeys(modelName);
    const key = schemaKeys.length === 1 ? (schemaKeys[0] ?? primaryKey) : primaryKey;
    const removed = { AND: [notListed(rt, modelName, primaryKey, ids), scope] };
    const row = await tx[modelName].findFirst({
        where: rt.whereId(id),
        select: { [name]: { where: removed, select: { [key]: true } } },
    });
    return {
        connect: ids.map((item) => ({ [primaryKey]: item })),
        disconnect: (row?.[name] ?? []).map((item: any) => ({ [key]: item[key] })),
    };
}

const unknownReference = (attribute: string): CrudClientError =>
    new CrudClientError(
        `Attribute "${attribute}" refers to an unknown resource`,
        422,
        ERROR_CODES.INVALID_RELATIONSHIP,
        { pointer: `/data/attributes/${attribute}` },
    );

/** 클라이언트가 정한 필드와, 그 값이 없는 행을 가리킬 때의 오류 */
type SentFields = ReadonlyMap<string, () => CrudClientError>;

/** 속성으로 보냈거나, 훅이 바꾸지 않은 관계가 정하는 필드 */
function sentFields(
    rt: CrudRuntime,
    attributes: Record<string, any>,
    writes: ReadonlyMap<string, RelationWrite>,
    data: Record<string, any>,
): SentFields {
    const sent = new Map<string, () => CrudClientError>();
    for (const [name, { value }] of writes) {
        if (data[name] !== value) continue;
        for (const key of ownedKeys(rt, name)) {
            if (data[key] !== undefined && data[key] !== attributes[key]) continue;
            sent.set(key, () =>
                invalidRelationship(`Relationship "${name}" refers to an unknown resource`, name),
            );
        }
    }
    for (const name of Object.keys(attributes)) {
        if (!writes.has(name)) sent.set(name, () => unknownReference(name));
    }
    return sent;
}

/** 저장할 외래 키 중 클라이언트가 정한, 같은 모델을 가리키는 것 */
interface SelfReference {
    name: string;
    /** 가리킬 행. 훅의 중첩 쓰기가 정해 값을 알 수 없으면 undefined. */
    target: Record<string, any> | undefined;
    unknown: () => CrudClientError;
}

/**
 * 비어 있거나 바뀌지 않는 참조는 뺀다. 복합 키의 일부만 보냈으면 나머지는 지금 행(`before`)의 값이다.
 */
function sentSelfReferences(
    rt: CrudRuntime,
    data: Record<string, any>,
    sent: SentFields,
    before?: Record<string, any> | null,
): SelfReference[] {
    const fields = [...(rt.graph.fields(rt.modelName) ?? [])];
    const isNested = (key: string) =>
        fields.some(([name]) => isObject(data[name]) && ownedKeys(rt, name).includes(key));
    return fields.flatMap(([name, field]): SelfReference[] => {
        const { fields: keys = [], references = [] } = field.relation ?? {};
        const unknown = keys.map((key) => sent.get(key)).find((error) => error !== undefined);
        if (!unknown || !rt.graph.sameModel(field.type, rt.modelName)) return [];

        const values = keys.map((key) => {
            if (data[key] !== undefined) return data[key];
            return isNested(key) ? undefined : before?.[key];
        });
        if (values.includes(null)) return [];
        if (values.includes(undefined)) return [{ name, target: undefined, unknown }];
        const isUnchanged = keys.every(
            (key, index) => isSet(before?.[key]) && String(before?.[key]) === String(values[index]),
        );
        if (isUnchanged) return [];
        const target = Object.fromEntries(
            references.map((reference, index) => [reference, values[index]] as const),
        );
        return [{ name, target, unknown }];
    });
}

/**
 * 같은 모델을 가리키는 외래 키의 대상이 `scope` 안에 있는지 저장하기 전에 확인한다. 저장이 먼저 실패하면
 * 그 오류(중복, 없는 관계 대상)가 범위 밖의 행이 있는지 드러낸다. 저장할 행 자신을 가리키는 것은 둔다.
 */
async function assertReferencesInScope(
    rt: CrudRuntime,
    tx: any,
    data: Record<string, any>,
    references: SelfReference[],
    scope: Where,
    before?: Record<string, any> | null,
): Promise<void> {
    for (const { target, unknown } of references) {
        if (!target) continue;
        const isItself = Object.entries(target).every(([key, value]) => {
            const own = data[key] === undefined ? before?.[key] : data[key];
            return own !== undefined && String(own) === String(value);
        });
        if (isItself) continue;
        if (!(await tx[rt.modelName].findFirst({ where: { AND: [target, scope] } }))) {
            throw unknown();
        }
    }
}

/**
 * 외래 키 위반(P2003)이 저장 전에 확인하지 못한 같은 모델의 행 때문일 수 있으면, 범위 밖의 행을
 * 보냈을 때와 같은 오류로 바꾼다. 값을 아는 참조는 이미 확인했으므로 그것 때문이 아니다.
 */
function explainReference(error: any, references: SelfReference[]): unknown {
    if (error?.code !== 'P2003') return error;
    return references.find(({ target }) => !target)?.unknown() ?? error;
}

/** 저장한 행을 가리키는 조건. `primaryKey` 옵션의 필드는 비어 있을 수 있어 스키마의 키를 먼저 쓴다. */
function storedRow(rt: CrudRuntime, row: any): Where {
    const isKnown = (key: string) => isSet(row?.[key]);
    for (const keys of [rt.graph.primaryKeys(rt.modelName), [rt.primaryKey]]) {
        if (keys.length > 0 && keys.every(isKnown)) {
            return Object.fromEntries(keys.map((key) => [key, row[key]] as const));
        }
    }
    throw new Error(`Cannot identify the stored ${rt.modelName} to check its scope`);
}

/**
 * 저장한 행이 여전히 `scope` 안인지 같은 트랜잭션에서 확인하고, 아니면 던져서 되돌린다.
 * 저장 전에는 알 수 없다: 범위를 정하는 값은 속성 · 관계 · 훅 어느 쪽으로도 들어오고, `scope` 는
 * 임의의 where 다. 클라이언트가 정한, 같은 모델을 가리키는 외래 키의 대상도 범위 안이어야 한다.
 */
async function assertStoredInScope(
    rt: CrudRuntime,
    tx: any,
    row: any,
    scope: Where,
    references: SelfReference[],
): Promise<void> {
    const stored = storedRow(rt, row);
    const within = (condition: Where): Promise<any> =>
        tx[rt.modelName].findFirst({ where: { AND: [stored, condition] } });
    // 외래 키가 먼저다: 없는 대상은 저장할 때 이미 거부되므로, 403 이 앞서면 둘이 구별된다.
    for (const { name, target, unknown } of references) {
        if (target) continue; // 저장하기 전에 확인했다.
        const keys = ownedKeys(rt, name);
        if (keys.some((key) => row[key] === null)) continue;
        if (!(await within({ [name]: { is: scope } }))) throw unknown();
    }
    if (!(await within(scope))) {
        throw new CrudClientError(
            `${rt.modelName} would be outside the allowed scope`,
            403,
            ERROR_CODES.OPERATION_NOT_ALLOWED,
            { pointer: '/data' },
        );
    }
}

/** 이 행의 열을 가리키는 자식을 이었는데 그 열이 비어 있으면 자식의 외래 키가 지워진다. */
const linksByNullable = (rt: CrudRuntime, name: string): string[] => {
    const relation = rt.graph.relation(rt.modelName, name);
    const opposite = rt.graph.opposite(rt.modelName, name);
    const { references = [] } =
        rt.graph.relation(relation?.type ?? '', opposite?.name ?? '')?.relation ?? {};
    return references.filter((key) => rt.graph.field(rt.modelName, key)?.isNullable);
};

function assertLinkable(
    rt: CrudRuntime,
    row: any,
    writes: ReadonlyMap<string, RelationWrite>,
): void {
    for (const [name, { value, targets = [] }] of writes) {
        if (value.disconnect || targets.length === 0) continue;
        if (linksByNullable(rt, name).some((key) => row?.[key] === null)) throw notLinkable(name);
    }
}

/**
 * 관계를 떼어내는 일. 이 행의 값을 저장하기 전에 불러 대상을 고르고, 돌려준 함수를 저장한 뒤에 불러
 * 실제로 떼어낸다. 먼저 떼어내면 그 관계에 건 `scope` 에서 이 행이 잠시 빠질 수 있다.
 */
type Task = (tx: any) => Promise<(() => Promise<void>) | undefined>;

/**
 * 목록 교체를 소프트 삭제로 바꾼다: 빠진 자식은 삭제 표시를 하고, 다시 들어온 자식은 되살린다.
 * 자식 모델과 외래 키는 스키마에서 정한다 — 요청의 `type` 은 어느 표를 고칠지 정하지 못한다.
 * 자식에 삭제 필드가 없거나 외래 키를 자식이 갖지 않으면 undefined (일반 `set`).
 */
function softReplace(
    rt: CrudRuntime,
    id: unknown,
    name: string,
    ids: unknown[],
    within: Where | undefined,
): Task | undefined {
    const { softDeleteField: field, graph, modelName } = rt;
    const relation = graph.relation(modelName, name);
    const foreignKey = graph.childForeignKey(modelName, name);
    if (!field || !relation || !foreignKey || !graph.field(relation.type, field)) return undefined;
    const childKey = rt.linkKey(relation.type);
    if (childKey === undefined) return undefined;
    const dropped = notListed(rt, relation.type, childKey, ids);

    return async (tx) => {
        const { type } = relation;
        let parent = id;
        if (foreignKey.references !== rt.primaryKey) {
            const row = await tx[modelName].findFirst({ where: { [rt.primaryKey]: id } });
            parent = row?.[foreignKey.references];
            if (parent === undefined || parent === null) return undefined;
        }
        const children = { [foreignKey.field]: parent };
        const listed = { [childKey]: { in: ids } };
        const remove = await chooseRows(
            rt,
            tx,
            type,
            { ...children, [field]: null, AND: [dropped] },
            within,
        );
        const restore = await chooseRows(
            rt,
            tx,
            type,
            { ...children, [field]: { not: null }, AND: [listed] },
            within,
        );
        return async () => {
            await remove({ [field]: new Date() });
            await restore({ [field]: null });
        };
    };
}

const hook = async (rt: CrudRuntime, name: string, value: any, req: Request): Promise<any> => {
    const result = await rt.options.hooks?.[name]?.(value, req);
    return result && typeof result === 'object' ? result : value;
};

/** 훅에 줄 관계 쓰기의 사본. id 는 그대로 둔다 (파서가 만든 객체일 수 있다). */
const copyWrite = (value: Record<string, any>): Record<string, any> =>
    Object.fromEntries(
        Object.entries(value).map(([action, refs]) => {
            if (Array.isArray(refs)) return [action, refs.map((item) => ({ ...item }))] as const;
            return [action, isObject(refs) ? { ...refs } : refs] as const;
        }),
    );

/**
 * 저장 전 훅. 관계 쓰기는 사본을 주고, 돌아온 내용이 같으면 엔진이 만든 것으로 되돌린다 — 훅이 깊은
 * 복사를 돌려줘도 보호가 남고, 제자리에서 고쳐도 훅이 바꾼 것으로 안다.
 */
async function beforeWrite(
    rt: CrudRuntime,
    name: string,
    data: Record<string, any>,
    writes: ReadonlyMap<string, RelationWrite>,
    req: Request,
): Promise<Record<string, any>> {
    const given = { ...data };
    for (const [relation, { value }] of writes) given[relation] = copyWrite(value);
    const result = { ...(await hook(rt, name, given, req)) };
    for (const [relation, { value }] of writes) {
        if (isDeepStrictEqual(result[relation], value)) result[relation] = value;
    }
    return result;
}

/** 훅이 바꾸거나 빼지 않은 관계 쓰기 */
const untouched = (
    writes: ReadonlyMap<string, RelationWrite>,
    data: Record<string, any>,
): ReadonlyMap<string, RelationWrite> =>
    new Map([...writes].filter(([name, { value }]) => data[name] === value));

const linkagesOf = (relationships: Record<string, any> | null | undefined) =>
    Object.entries(relationships ?? {}).flatMap(([name, relationship]) => {
        if (!isObject(relationship)) {
            throw invalidRelationship(`Relationship "${name}" must be an object`, name);
        }
        return relationship.data === undefined ? [] : [[name, relationship.data] as const];
    });

/** 관계 변경이 섞인 update 를 준비한다. 리소스 수정과 관계 라우트가 함께 쓴다. */
async function prepareUpdateData(
    rt: CrudRuntime,
    req: Request,
    id: unknown,
    attributes: Record<string, any>,
    linkages: (readonly [string, unknown])[],
    change: RelationChange,
    include: any,
    created: ReadonlySet<string> | undefined,
): Promise<PreparedWrite> {
    const scope = await rt.scope(req);
    const isReachable = await rt.assertReachable(id, scope, 'alive', created);
    let data = { ...attributes };
    const writes = new Map<string, RelationWrite>();
    for (const [name, linkage] of linkages) {
        assertAllowed(rt, name, `/data/relationships/${name}`);
        const write = relationWrite(rt, name, linkage, change);
        if (!write) continue;
        if (!created) {
            await assertTargetsInScope(rt, rt.client, name, write, scope, id);
            await assertSameKey(rt, rt.client, name, write, id);
        }
        writes.set(name, write);
        data[name] = write.value;
    }
    // 훅을 거치지 않은 행은 앞선 작업이 범위 안으로 들여와도 저장하지 않는다.
    const skipsHook = !isReachable && rt.options.hooks?.beforeUpdate !== undefined;
    if (isReachable) data = await beforeWrite(rt, 'beforeUpdate', data, writes, req);
    const sent = sentFields(rt, attributes, writes, data);
    const engineWrites = untouched(writes, data);

    const tasks: Task[] = [];
    // 떼어낸 뒤에 저장할 필드
    const deferred = new Set([rt.primaryKey]);
    rt.graph.fields(rt.modelName)?.forEach((_field, name) => {
        if (ownedKeys(rt, name).includes(rt.primaryKey)) deferred.add(name);
    });
    writes.forEach((write, name) => {
        // 훅이 이 관계를 바꿨거나 뺐다면 훅의 뜻을 따른다.
        if (data[name] !== write.value) return;
        const { replacedWith: ids } = write;
        const target = rt.graph.relation(rt.modelName, name)?.type ?? '';
        const within = rt.graph.sameModel(target, rt.modelName) ? scope : undefined;
        const softTask = ids && softReplace(rt, id, name, ids, within);
        if (softTask) {
            tasks.push(softTask);
            deferred.add(name);
            data = { ...data, [name]: { connect: write.value.set } };
            return;
        }
        const detach = detachChildren(rt, id, name, write, scope);
        if (detach) {
            tasks.push(detach.task);
            deferred.add(name);
            data = { ...data, [name]: detach.value };
        } else if (ids && hasUnseenRows(rt, target, scope)) {
            deferred.add(name);
            tasks.push(async (tx) => {
                data = { ...data, [name]: await replaceVisible(rt, tx, id, name, ids, within) };
                return undefined;
            });
        }
    });

    let references: SelfReference[] = [];
    return {
        needsTransaction:
            tasks.length > 0 ||
            scope !== undefined ||
            needsForeignKeys(rt, data, writes) ||
            [...engineWrites.keys()].some((name) => linksByNullable(rt, name).length > 0),
        async execute(tx) {
            if (skipsHook) throw rt.notFound();
            // 범위 밖의 행도 없는 행도 저장할 때 같은 곳에서 멈춘다 (앞선 작업이 만든 행일 수 있다).
            const before =
                scope && (await tx[rt.modelName].findFirst({ where: rt.whereId(id, scope) }));
            if (scope && !before) throw rt.notFound();
            for (const [name, write] of writes) {
                await assertTargetsInScope(rt, tx, name, write, scope, id);
            }
            for (const [name, write] of engineWrites) await assertSameKey(rt, tx, name, write, id);
            data = await unifyForeignKeys(rt, tx, data, writes, attributes, id);
            if (scope) {
                references = sentSelfReferences(rt, data, sent, before);
                await assertReferencesInScope(rt, tx, data, references, scope, before);
            }
            const save = (where: Where, fields: Record<string, any>): Promise<any> =>
                tx[rt.modelName].update({ where, data: fields, ...(include && { include }) });
            const pick = (isDeferred: boolean) =>
                Object.fromEntries(
                    Object.entries(data).filter(([name]) => deferred.has(name) === isDeferred),
                );
            const where = rt.whereId(id, scope, rt.aliveCondition);
            let row: any;
            if (tasks.length === 0) {
                row = await save(where, data);
            } else {
                // 이 행의 값은 scope 를 건 문장으로 저장하고, 관계만 그 뒤에 바꾼다 ({@link Task}).
                const detaching: Awaited<ReturnType<Task>>[] = [];
                for (const task of tasks) detaching.push(await task(tx));
                await save(where, pick(false));
                for (const detach of detaching) await detach?.();
                row = await save(rt.whereId(id), pick(true));
            }
            assertLinkable(rt, row, engineWrites);
            if (scope) await assertStoredInScope(rt, tx, row, scope, references);
            return row;
        },
        explain: (error) => rt.explainMiss(explainReference(error, references), id, scope),
        after: (result) => hook(rt, 'afterUpdate', result, req),
    };
}

/**
 * 외래 키에 이 리소스의 id 가 들어 있는 관계. 속성으로 id 를 바꿀 수 없듯이 관계로도 바꿀 수 없다.
 * 같은 id 인지는 DB 가 판단한다 (UUID 의 대소문자 등). 없는 행은 저장할 때 404 가 된다.
 */
async function assertSameKey(
    rt: CrudRuntime,
    client: any,
    name: string,
    { value }: RelationWrite,
    id: unknown,
): Promise<void> {
    const { type = '', relation } = rt.graph.relation(rt.modelName, name) ?? {};
    const position = relation?.fields.indexOf(rt.primaryKey) ?? -1;
    if (position < 0) return;
    const find = (...conditions: Where[]): Promise<any> =>
        client[rt.modelName].findFirst({ where: rt.whereId(id, ...conditions) });
    const cleared = Object.keys(clearedKeys(rt, name));
    let isSame = cleared.length > 0 && !cleared.includes(rt.primaryKey);
    if (value.connect) {
        const target = await client[type].findFirst({ where: value.connect });
        const key = target?.[relation?.references[position] ?? ''];
        isSame = isSet(key) && Boolean(await find({ [rt.primaryKey]: key }));
    }
    if (!isSame && (await find())) {
        throw invalidRelationship(`Relationship "${name}" cannot be changed`, name);
    }
}

/** 외래 키가 곧 `primaryKey` 인 관계로 이을 때 정해지는 id */
async function linkedKey(rt: CrudRuntime, data: Record<string, any>): Promise<unknown> {
    for (const [name, value] of Object.entries(data)) {
        const { type = '', relation } = rt.graph.relation(rt.modelName, name) ?? {};
        const position = relation?.fields.indexOf(rt.primaryKey) ?? -1;
        if (position < 0 || !isObject(value?.connect)) continue;
        const target = await rt.client[type].findFirst({ where: value.connect });
        return target?.[relation?.references[position] ?? ''];
    }
    return undefined;
}

export async function prepareCreate(
    rt: CrudRuntime,
    req: Request,
    include?: any,
    created?: ReadonlySet<string>,
): Promise<PreparedWrite> {
    const resource = req.body?.data;
    if (!resource) {
        throw badRequest(
            'Request must contain a data object',
            ERROR_CODES.INVALID_REQUEST,
            '/data',
        );
    }
    assertResource(resource);
    validateRequest(rt, 'create', req);

    let data = clientAttributes(rt, resource.attributes ?? {});
    const { primaryKey } = rt;
    if (resource.id !== undefined && resource.id !== null && resource.id !== '') {
        if (data[primaryKey] !== undefined && String(data[primaryKey]) !== String(resource.id)) {
            throw badRequest(
                `Resource id "${resource.id}" does not match attribute "${primaryKey}"`,
                'ID_MISMATCH',
                '/data/id',
            );
        }
        assertAllowed(rt, primaryKey, '/data/id');
        // 스키마를 모르면 타입을 추정하지 않고 보낸 값을 쓴다.
        data[primaryKey] =
            rt.policy.hasSchema || rt.options.primaryKeyParser
                ? rt.parseId(String(resource.id))
                : resource.id;
    }
    const scope = await rt.scope(req);
    const writes = new Map<string, RelationWrite>();
    for (const [name, linkage] of linkagesOf(resource.relationships)) {
        assertAllowed(rt, name, `/data/relationships/${name}`);
        const write = relationWrite(rt, name, linkage, 'add');
        if (!write) {
            assertSameTarget(name, data, clearedKeys(rt, name));
            continue;
        }
        if (!created) await assertTargetsInScope(rt, rt.client, name, write, scope);
        writes.set(name, write);
        data[name] = write.value;
    }
    const attributes = { ...data };
    data = await beforeWrite(rt, 'beforeCreate', data, writes, req);
    const sent = sentFields(rt, attributes, writes, data);
    const engineWrites = untouched(writes, data);

    let references: SelfReference[] = [];
    return {
        createdId: data[primaryKey] ?? (await linkedKey(rt, data)),
        needsTransaction:
            scope !== undefined ||
            needsForeignKeys(rt, data, writes) ||
            [...engineWrites.keys()].some((name) => linksByNullable(rt, name).length > 0),
        async execute(tx) {
            for (const [name, write] of writes) {
                await assertTargetsInScope(rt, tx, name, write, scope);
            }
            data = await unifyForeignKeys(rt, tx, data, writes, attributes);
            if (scope) {
                references = sentSelfReferences(rt, data, sent);
                await assertReferencesInScope(rt, tx, data, references, scope);
            }
            const row = await tx[rt.modelName].create({ data, ...(include && { include }) });
            assertLinkable(rt, row, engineWrites);
            if (scope) await assertStoredInScope(rt, tx, row, scope, references);
            return row;
        },
        explain: async (error) => explainReference(error, references),
        after: (result) => hook(rt, 'afterCreate', result, req),
    };
}

export async function prepareUpdate(
    rt: CrudRuntime,
    req: Request,
    include?: any,
    created?: ReadonlySet<string>,
): Promise<PreparedWrite> {
    const id = rt.idFrom(req);
    const resource = req.body?.data;
    if (!resource) {
        const example = { data: { type: rt.resourceType, id: String(id), attributes: {} } };
        throw badRequest(
            `Request must contain a data object following JSON:API specification. Expected format: ${JSON.stringify(example)}`,
            ERROR_CODES.INVALID_REQUEST,
            '/data',
        );
    }
    assertResource(resource, String(req.params[rt.primaryKey] ?? req.params.id));
    validateRequest(rt, 'update', req);
    return prepareUpdateData(
        rt,
        req,
        id,
        clientAttributes(rt, resource.attributes ?? {}, id),
        linkagesOf(resource.relationships),
        'replace',
        include,
        created,
    );
}

/** 관계 하나만 바꾼다 (`/:id/relationships/:relation`, atomic 의 `ref.relationship`). */
export async function prepareRelationChange(
    rt: CrudRuntime,
    req: Request,
    name: string,
    change: RelationChange,
    created?: ReadonlySet<string>,
): Promise<PreparedWrite> {
    const id = rt.idFrom(req);
    const linkage = req.body?.data;
    if (linkage === undefined || (linkage === null && change !== 'replace')) {
        throw badRequest(
            'Request must contain data field with relationship identifiers',
            ERROR_CODES.INVALID_REQUEST,
            '/data',
        );
    }
    return prepareUpdateData(rt, req, id, {}, [[name, linkage]], change, undefined, created);
}

export async function prepareDestroy(
    rt: CrudRuntime,
    req: Request,
    created?: ReadonlySet<string>,
): Promise<PreparedWrite> {
    const id = rt.idFrom(req);
    const scope = await rt.scope(req);
    const isReachable = await rt.assertReachable(id, scope, 'alive', created);
    const skipsHook = !isReachable && rt.options.hooks?.beforeDestroy !== undefined;
    if (isReachable) await rt.options.hooks?.beforeDestroy?.(id, req);
    const where = rt.whereId(id, scope, rt.aliveCondition);
    return {
        needsTransaction: false,
        async execute(tx) {
            if (skipsHook) throw rt.notFound();
            return rt.softDeleteField
                ? tx[rt.modelName].update({ where, data: { [rt.softDeleteField]: new Date() } })
                : tx[rt.modelName].delete({ where });
        },
        explain: (error) => rt.explainMiss(error, id, scope),
        async after(result) {
            await rt.options.hooks?.afterDestroy?.(id, req);
            return result;
        },
    };
}

export async function prepareRecover(rt: CrudRuntime, req: Request): Promise<PreparedWrite> {
    const field = rt.softDeleteField as string;
    const id = rt.idFrom(req);
    validateRequest(rt, 'recover', req);
    const scope = await rt.scope(req);
    await rt.assertReachable(id, scope, 'deleted');
    await rt.options.hooks?.beforeRecover?.(id, req);
    const where: Where = rt.whereId(id, scope, { [field]: { not: null } });
    return {
        needsTransaction: false,
        execute: (tx) => tx[rt.modelName].update({ where, data: { [field]: null } }),
        async explain(error: any) {
            if (error?.code !== 'P2025') return error;
            const active = await rt.model.findFirst({ where: rt.whereId(id, scope) });
            return active ? rt.alreadyActive() : rt.notFound();
        },
        after: (result) => hook(rt, 'afterRecover', result, req),
    };
}
