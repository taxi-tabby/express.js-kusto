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
    /** 여러 문장으로 나뉘어 트랜잭션이 필요한가 */
    readonly needsTransaction: boolean;
    execute(tx: any): Promise<any>;
    /** 실행 오류를 응답할 오류로 바꾼다. 트랜잭션이 끝난 뒤에 부른다. */
    explain(error: unknown): Promise<unknown>;
    /** after 훅. 훅이 값을 돌려주면 그것이 응답할 결과다. */
    after(result: any): Promise<any>;
}

/*
 * `prepare*` 의 `inBatch`: `/atomic` 의 한 작업인가. 앞선 작업에 달린 검사를 저장할 때로 미룬다.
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

/** 이 행이 가진 외래 키 필드들. 관계가 외래 키를 갖지 않으면 빈 배열. */
const ownedKeys = (rt: CrudRuntime, name: string): string[] =>
    rt.graph.relation(rt.modelName, name)?.relation?.fields ?? [];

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
function clearedKeys(rt: CrudRuntime, name: string): Record<string, null> {
    const optional = ownedKeys(rt, name).filter(
        (key) => rt.graph.field(rt.modelName, key)?.isNullable === true,
    );
    const others = [...(rt.graph.fields(rt.modelName)?.keys() ?? [])]
        .filter((other) => other !== name)
        .flatMap((other) => ownedKeys(rt, other));
    const own = optional.filter((key) => !others.includes(key));
    return Object.fromEntries((own.length > 0 ? own : optional).map((key) => [key, null] as const));
}

/**
 * 엔진이 만든 관계 쓰기를 외래 키로 바꿔야 하는가. Prisma 는 한 번의 쓰기에 외래 키 필드와, 외래 키를
 * 이 행이 갖는 관계의 쓰기를 섞어 받지 않는다. 또 `disconnect` 는 나눠 쓰는 열까지 모두 비운다.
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
    return (
        names.some((name) => ownedKeys(rt, name).some((key) => data[key] !== undefined)) ||
        owning.some(([name, { value }]) => {
            const cleared = Object.keys(clearedKeys(rt, name)).length;
            return value.disconnect && cleared < ownedKeys(rt, name).length;
        })
    );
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
        if (byHook.some((key) => String(data[key]) !== String(foreignKey[key]))) {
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

/** 반대편이 외래 키를 가진 1:1 관계를 비울 때, 보이지 않는 행과의 연결은 목록처럼 그대로 둔다. */
function keepHiddenLink(
    rt: CrudRuntime,
    name: string,
    write: RelationWrite,
    scope: Where | undefined,
): RelationWrite {
    const relation = rt.graph.relation(rt.modelName, name);
    if (!scope || !relation || write.value.disconnect !== true) return write;
    if (ownedKeys(rt, name).length > 0) return write;
    if (!rt.graph.sameModel(relation.type, rt.modelName)) return write;
    return { ...write, value: { disconnect: scope } };
}

/**
 * `scope` 가 있을 때 같은 모델의 목록을 바꾸는 Prisma 조각. `set` 은 요청에 없는 행을 모두 떼어내는데,
 * 요청자가 볼 수 없는(`scope` 밖의) 행은 뺀 것이 아니라 모르는 것이므로 이어진 채로 둔다.
 * 저장과 같은 트랜잭션에서 볼 수 있는 행만 읽고, 떼어낼 때도 `scope` 를 다시 건다.
 */
async function replaceVisible(
    rt: CrudRuntime,
    tx: any,
    id: unknown,
    name: string,
    ids: unknown[],
    scope: Where,
): Promise<Record<string, any>> {
    const { primaryKey } = rt;
    // `primaryKey` 옵션의 필드는 비어 있을 수 있으므로, 떼어낼 행은 되도록 스키마의 키로 가리킨다.
    const schemaKeys = rt.graph.primaryKeys(rt.modelName);
    const key = schemaKeys.length === 1 ? (schemaKeys[0] ?? primaryKey) : primaryKey;
    const row = await tx[rt.modelName].findFirst({
        where: rt.whereId(id),
        select: { [name]: { where: scope, select: { [key]: true, [primaryKey]: true } } },
    });
    const kept = new Set(ids);
    const removed = (row?.[name] ?? []).filter((item: any) => !kept.has(item[primaryKey]));
    return {
        connect: ids.map((item) => ({ [primaryKey]: item })),
        disconnect: removed.map((item: any) => ({ [key]: item[key], AND: [scope] })),
    };
}

/** 클라이언트가 속성으로 보낸, 같은 모델을 가리키는 외래 키 */
function sentSelfReferences(rt: CrudRuntime, clientFields: ReadonlySet<string>) {
    return [...(rt.graph.fields(rt.modelName) ?? [])].flatMap(([name, field]) => {
        const { fields: keys = [], references = [] } = field.relation ?? {};
        const sent = keys.find((key) => clientFields.has(key));
        if (sent === undefined || !rt.graph.sameModel(field.type, rt.modelName)) return [];
        return [{ name, keys, references, sent }];
    });
}

const unknownReference = (attribute: string): CrudClientError =>
    new CrudClientError(
        `Attribute "${attribute}" refers to an unknown resource`,
        422,
        ERROR_CODES.INVALID_RELATIONSHIP,
        { pointer: `/data/attributes/${attribute}` },
    );

/**
 * 외래 키 위반(P2003)이 같은 모델의 없는 행 때문이면, 범위 밖의 행을 보냈을 때와 같은 오류로 바꾼다.
 * 다른 외래 키 때문이면 원래 오류를 둔다. 복합 키의 일부만 보냈으면 나머지는 저장 직전 행
 * (`before`)의 값이고, 그래도 다 알 수 없으면 원래 오류를 드러내지 않는 쪽을 택한다.
 */
async function explainReference(
    rt: CrudRuntime,
    error: any,
    data: Record<string, any>,
    scope: Where | undefined,
    clientFields: ReadonlySet<string>,
    before?: Record<string, any> | null,
): Promise<unknown> {
    if (error?.code !== 'P2003' || !scope) return error;
    for (const { keys, references, sent } of sentSelfReferences(rt, clientFields)) {
        const valueOf = (key: string) => (data[key] === undefined ? before?.[key] : data[key]);
        const row = Object.fromEntries(keys.map((key) => [key, valueOf(key)] as const));
        if (keys.some((key) => row[key] === null)) continue;
        if (keys.some((key) => row[key] === undefined)) return unknownReference(sent);
        const target = Object.fromEntries(
            keys.map((key, index) => [references[index], row[key]] as const),
        );
        if (!(await rt.model.findFirst({ where: { AND: [target, scope] } }))) {
            return unknownReference(sent);
        }
    }
    return error;
}

/**
 * 저장한 행이 여전히 `scope` 안인지 같은 트랜잭션에서 확인하고, 아니면 던져서 되돌린다.
 * 저장 전에는 알 수 없다: 범위를 정하는 값은 속성 · 관계 · 훅 어느 쪽으로도 들어오고, `scope` 는
 * 임의의 where 다. 같은 모델을 가리키는 외래 키를 속성으로 보냈다면 그 대상도 범위 안이어야 한다.
 */
async function assertStoredInScope(
    rt: CrudRuntime,
    tx: any,
    row: any,
    scope: Where,
    clientFields: ReadonlySet<string>,
): Promise<void> {
    const within = (condition: Where): Promise<any> =>
        tx[rt.modelName].findFirst({ where: rt.whereId(row[rt.primaryKey], condition) });
    // 외래 키가 먼저다: 없는 대상은 저장할 때 이미 거부되므로, 403 이 앞서면 둘이 구별된다.
    for (const { name, keys, sent } of sentSelfReferences(rt, clientFields)) {
        if (keys.some((key) => row[key] === null)) continue;
        if (!(await within({ [name]: { is: scope } }))) throw unknownReference(sent);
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

type Task = (tx: any) => Promise<void>;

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
    // SQL 의 NOT IN 은 NULL 인 행을 고르지 않는다. `primaryKey` 옵션의 필드는 비어 있을 수 있다.
    const dropped: Where = graph.field(relation.type, childKey)?.isNullable
        ? { OR: [{ [childKey]: null }, { [childKey]: { notIn: ids } }] }
        : { [childKey]: { notIn: ids } };

    return async (tx) => {
        let parent = id;
        if (foreignKey.references !== rt.primaryKey) {
            const row = await tx[modelName].findFirst({ where: { [rt.primaryKey]: id } });
            parent = row?.[foreignKey.references];
            if (parent === undefined || parent === null) return;
        }
        const children = tx[relation.type];
        await children.updateMany({
            where: {
                [foreignKey.field]: parent,
                [field]: null,
                AND: [dropped, ...(within ? [within] : [])],
            },
            data: { [field]: new Date() },
        });
        await children.updateMany({
            where: {
                [foreignKey.field]: parent,
                [field]: { not: null },
                [childKey]: { in: ids },
                ...(within && { AND: [within] }),
            },
            data: { [field]: null },
        });
    };
}

const hook = async (rt: CrudRuntime, name: string, value: any, req: Request): Promise<any> => {
    const result = await rt.options.hooks?.[name]?.(value, req);
    return result && typeof result === 'object' ? result : value;
};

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
    inBatch: boolean,
): Promise<PreparedWrite> {
    const scope = await rt.scope(req);
    await rt.assertReachable(id, scope, 'alive');
    const clientFields = new Set(Object.keys(attributes));
    let data = { ...attributes };
    const writes = new Map<string, RelationWrite>();
    for (const [name, linkage] of linkages) {
        assertAllowed(rt, name, `/data/relationships/${name}`);
        const parsed = relationWrite(rt, name, linkage, change);
        if (!parsed) continue;
        const write = keepHiddenLink(rt, name, parsed, scope);
        if (!inBatch) await assertTargetsInScope(rt, rt.client, name, write, scope, id);
        writes.set(name, write);
        data[name] = write.value;
    }
    data = await hook(rt, 'beforeUpdate', data, req);

    const tasks: Task[] = [];
    writes.forEach((write, name) => {
        // 훅이 이 관계를 바꿨거나 뺐다면 훅의 뜻을 따른다.
        const { replacedWith: ids } = write;
        if (!ids || data[name] !== write.value) return;
        const target = rt.graph.relation(rt.modelName, name)?.type;
        const within = target && rt.graph.sameModel(target, rt.modelName) ? scope : undefined;
        const task = softReplace(rt, id, name, ids, within);
        if (task) {
            tasks.push(task);
            data = { ...data, [name]: { connect: write.value.set } };
        } else if (within) {
            tasks.push(async (tx) => {
                data = { ...data, [name]: await replaceVisible(rt, tx, id, name, ids, within) };
            });
        }
    });

    let before: Record<string, any> | null | undefined;
    return {
        needsTransaction:
            tasks.length > 0 || scope !== undefined || needsForeignKeys(rt, data, writes),
        async execute(tx) {
            for (const [name, write] of writes) {
                await assertTargetsInScope(rt, tx, name, write, scope, id);
            }
            for (const task of tasks) await task(tx);
            data = await unifyForeignKeys(rt, tx, data, writes, attributes, id);
            // 실패를 설명할 때는 트랜잭션이 (`/atomic` 의 앞선 작업까지) 되돌려져 있어 지금 읽어 둔다.
            const partial = sentSelfReferences(rt, clientFields).some(({ keys }) =>
                keys.some((key) => data[key] === undefined),
            );
            if (scope && partial) {
                before = await tx[rt.modelName].findFirst({ where: rt.whereId(id, scope) });
            }
            const row = await tx[rt.modelName].update({
                where: rt.whereId(id, scope, rt.aliveCondition),
                data,
                ...(include && { include }),
            });
            if (scope) await assertStoredInScope(rt, tx, row, scope, clientFields);
            return row;
        },
        explain: async (error) =>
            rt.explainMiss(
                await explainReference(rt, error, data, scope, clientFields, before),
                id,
                scope,
            ),
        after: (result) => hook(rt, 'afterUpdate', result, req),
    };
}

export async function prepareCreate(
    rt: CrudRuntime,
    req: Request,
    include?: any,
    inBatch = false,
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
    const clientFields = new Set(Object.keys(data));
    const writes = new Map<string, RelationWrite>();
    for (const [name, linkage] of linkagesOf(resource.relationships)) {
        assertAllowed(rt, name, `/data/relationships/${name}`);
        const write = relationWrite(rt, name, linkage, 'add');
        if (!write) {
            assertSameTarget(name, data, clearedKeys(rt, name));
            continue;
        }
        if (!inBatch) await assertTargetsInScope(rt, rt.client, name, write, scope);
        writes.set(name, write);
        data[name] = write.value;
    }
    const attributes = { ...data };
    data = await hook(rt, 'beforeCreate', data, req);

    return {
        needsTransaction: scope !== undefined || needsForeignKeys(rt, data, writes),
        async execute(tx) {
            for (const [name, write] of writes) {
                await assertTargetsInScope(rt, tx, name, write, scope);
            }
            data = await unifyForeignKeys(rt, tx, data, writes, attributes);
            const row = await tx[rt.modelName].create({ data, ...(include && { include }) });
            if (scope) await assertStoredInScope(rt, tx, row, scope, clientFields);
            return row;
        },
        explain: (error) => explainReference(rt, error, data, scope, clientFields),
        after: (result) => hook(rt, 'afterCreate', result, req),
    };
}

export async function prepareUpdate(
    rt: CrudRuntime,
    req: Request,
    include?: any,
    inBatch = false,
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
        inBatch,
    );
}

/** 관계 하나만 바꾼다 (`/:id/relationships/:relation`, atomic 의 `ref.relationship`). */
export async function prepareRelationChange(
    rt: CrudRuntime,
    req: Request,
    name: string,
    change: RelationChange,
    inBatch = false,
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
    return prepareUpdateData(rt, req, id, {}, [[name, linkage]], change, undefined, inBatch);
}

export async function prepareDestroy(rt: CrudRuntime, req: Request): Promise<PreparedWrite> {
    const id = rt.idFrom(req);
    const scope = await rt.scope(req);
    await rt.assertReachable(id, scope, 'alive');
    await rt.options.hooks?.beforeDestroy?.(id, req);
    const where = rt.whereId(id, scope, rt.aliveCondition);
    return {
        needsTransaction: false,
        execute: (tx) =>
            rt.softDeleteField
                ? tx[rt.modelName].update({ where, data: { [rt.softDeleteField]: new Date() } })
                : tx[rt.modelName].delete({ where }),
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
