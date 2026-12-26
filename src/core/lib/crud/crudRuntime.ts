import type { Request } from 'express';
import type { RequestConfig } from '@lib/http/validation/requestHandler';
import { ERROR_CODES } from '@lib/http/errors/errorCodes';
import { HttpRejection } from '@lib/http/errors/httpRejection';
import { CrudClientError } from '@lib/crud/crudClientError';
import {
    DEFAULT_PRIMARY_KEY,
    DEFAULT_SOFT_DELETE_FIELD,
    type AllowList,
} from '@lib/crud/crudConstants';
import { CrudFieldPolicy, type CrudFieldPolicyOptions } from '@lib/crud/crudFieldPolicy';
import {
    CrudQueryParser,
    PrismaQueryBuilder,
    type CrudQueryParams,
    type RelationGuard,
    type ResourceSchema,
} from '@lib/crud/crudHelpers';
import { CrudModelGraph } from '@lib/crud/crudModelGraph';
import { getSmartPrimaryKeyParser } from '@lib/crud/primaryKeyParsers';
import type { MiddlewareHandlerFunction } from '@lib/http/routing/expressRouter';

type Hook = (value: any, req: Request) => any;

/** 엔진이 읽는 CRUD 옵션. 사용자에게 보이는 (모델별로 강타입인) 선언은 `ExpressRouter.CRUD` 다. */
export interface CrudOptions extends CrudFieldPolicyOptions {
    only?: readonly string[] | undefined;
    except?: readonly string[] | undefined;
    primaryKey?: string;
    primaryKeyParser?: (value: string) => any;
    resourceType?: string;
    includeMerge?: boolean;
    allowedAttributes?: AllowList;
    maxPageSize?: number;
    atomic?: boolean;
    maxAtomicOperations?: number;
    scope?: (req: Request) => unknown;
    softDelete?: {
        enabled: boolean;
        field?: string;
        allowIncludeDeleted?: boolean | ((req: Request) => boolean);
    };
    middleware?: Record<string, MiddlewareHandlerFunction[] | undefined>;
    validation?: Record<string, RequestConfig | undefined>;
    hooks?: Record<string, Hook | undefined>;
}

export type Where = Record<string, unknown>;

/** undefined 값이 든 조건은 Prisma 가 조용히 버려 범위가 전체로 넓어진다. */
function hasUndefined(value: unknown): boolean {
    if (value === undefined) return true;
    if (Array.isArray(value)) return value.some(hasUndefined);
    if (value === null || typeof value !== 'object') return false;
    if (Object.getPrototypeOf(value) !== Object.prototype) return false;
    return Object.values(value).some(hasUndefined);
}

/** 한 번에 `scope` 를 확인하는 행 수. DB 마다 한 쿼리의 매개변수 수에 한도가 있다 (SQLite 999). */
const SCOPE_CHECK_BATCH = 200;

/**
 * `CRUD()` 호출 하나의 해석된 설정과, 모든 라우트가 함께 쓰는 조회 규칙.
 * 어떤 입구(개별 라우트 · 관계 라우트 · `/atomic`)로 들어와도 같은 범위와 삭제 규칙을 거치게 한다.
 */
export class CrudRuntime {
    readonly graph: CrudModelGraph;
    readonly policy: CrudFieldPolicy;
    readonly primaryKey: string;
    readonly resourceType: string;
    /** 소프트 삭제가 켜져 있을 때만 그 필드 이름 */
    readonly softDeleteField: string | undefined;
    private readonly keyParser: (value: string) => any;
    private readonly scopes = new WeakMap<Request, Promise<Where | undefined>>();

    constructor(
        readonly databaseName: string,
        readonly client: any,
        readonly modelName: string,
        readonly options: CrudOptions = {},
    ) {
        this.graph = new CrudModelGraph(databaseName);
        this.primaryKey = options.primaryKey || DEFAULT_PRIMARY_KEY;
        this.policy = new CrudFieldPolicy(this.graph, modelName, this.primaryKey, options);
        this.resourceType = options.resourceType || modelName.toLowerCase();
        this.softDeleteField = options.softDelete?.enabled
            ? options.softDelete.field || DEFAULT_SOFT_DELETE_FIELD
            : undefined;
        this.keyParser =
            options.primaryKeyParser ||
            getSmartPrimaryKeyParser(this.primaryKey, this.graph.field(modelName, this.primaryKey));
    }

    get model(): any {
        return this.client[this.modelName];
    }

    /** 응답 변환용 스키마 문맥. 스키마를 못 읽었으면 undefined (모양으로 추정). */
    get schema(): ResourceSchema | undefined {
        if (!this.policy.hasSchema) return undefined;
        return {
            graph: this.graph,
            modelName: this.modelName,
            rootModel: this.modelName,
            rootType: this.resourceType,
            rootKey: this.primaryKey,
        };
    }

    /** 관계 대상을 가리키는 필드. 복합 키처럼 한 필드로 가리킬 수 없으면 undefined. */
    linkKey(modelName: string): string | undefined {
        if (this.policy.isKeyedRoot(modelName)) return this.primaryKey;
        const keys = this.graph.primaryKeys(modelName);
        return keys.length === 1 ? keys[0] : undefined;
    }

    /** 식별자 문자열을 키 타입으로. 형식이 틀리면 400. */
    parseId(raw: unknown): any {
        const invalid = () =>
            new CrudClientError(
                `Invalid ${this.primaryKey} parameter`,
                400,
                ERROR_CODES.VALIDATION_ERROR,
            );
        if (typeof raw !== 'string' || raw.trim() === '') throw invalid();
        try {
            return this.keyParser(raw);
        } catch (error) {
            if (error instanceof HttpRejection) throw error;
            throw invalid();
        }
    }

    /** 라우트는 `/:${primaryKey}` 로 등록된다. 부모 폴더의 `[id]` 와 헷갈리지 않게 그 이름을 먼저 본다. */
    idFrom(req: Request): any {
        return this.parseId(req.params[this.primaryKey] ?? req.params.id);
    }

    parseQuery(req: Request): CrudQueryParams {
        const { graph, modelName } = this;
        const params = CrudQueryParser.parseQuery(
            req,
            modelName,
            undefined,
            this.policy.hasSchema
                ? (path) => {
                      const segments = path.split('.');
                      const name = segments.pop() ?? '';
                      const model = this.policy.modelAt(segments.join('.'));
                      return model === undefined ? undefined : graph.field(model, name);
                  }
                : undefined,
        );
        this.policy.enforce(params);
        params.include = CrudQueryParser.mergeDefaultIncludes(
            params.include,
            this.options.defaultIncludes,
        );
        return params;
    }

    /**
     * 관계로 닿는 행의 조건. 루트에서 볼 수 없는 행은 관계로 돌아가도 볼 수 없어야 한다.
     * 소프트 삭제는 같은 필드를 가진 모델의 목록 관계에, `scope` 는 루트 모델에 적용한다.
     */
    async relationGuard(req: Request): Promise<RelationGuard> {
        const scope = await this.scope(req);
        const alive = this.includesDeleted(req) ? undefined : this.aliveCondition;
        return (modelName, isList) => {
            const conditions: Where[] = [];
            if (isList && alive && this.graph.field(modelName, this.softDeleteField ?? '')) {
                conditions.push(alive);
            }
            if (scope && this.graph.sameModel(modelName, this.modelName)) conditions.push(scope);
            return conditions.length > 1 ? { AND: conditions } : conditions[0];
        };
    }

    /** 조회의 Prisma select/include. select 에는 식별자를 언제나 보탠다. 내보내기 전에 {@link guarded} 를 거친다. */
    readShape(params: CrudQueryParams): { select?: any; include?: any } {
        if (params.select && this.projection(params)) {
            return this.readShape({ include: this.includedPaths(params) });
        }
        return this.buildShape(params);
    }

    /**
     * 함수형 serializer 는 온전한 행을 받아야 한다 (`select` 로 뺀 필드를 보고 감출지 정할 수 있다).
     * 그런 요청은 행을 모두 읽고, serializer 를 거친 뒤 이 select 로 줄인다.
     */
    projection(params: CrudQueryParams): Record<string, any> | undefined {
        if (!params.select?.length) return undefined;
        const paths = ['', ...this.includedPaths(params)];
        return this.policy.hasFunctionSerializer(paths)
            ? this.buildShape(params).select
            : undefined;
    }

    /**
     * 목록 관계에 조건을 건다. Prisma 는 단일 관계의 where 를 받지 않는다({@link hideOutOfScope}).
     * 훅이 관계를 바꿀 수 있으므로 before 훅 뒤에 부른다. 훅의 조건은 남기고 함께 건다.
     * 훅이 돌려준 객체는 요청들이 공유할 수 있어 고치지 않고 새로 만든다.
     */
    guarded<T extends { select?: any; include?: any }>(find: T, guard: RelationGuard): T {
        return this.guardShape(find, this.modelName, guard);
    }

    private guardShape(shape: any, modelName: string, guard: RelationGuard): any {
        const guarded = { ...shape };
        for (const part of ['select', 'include'] as const) {
            if (!shape[part]) continue;
            guarded[part] = { ...shape[part] };
            for (const [name, value] of Object.entries<any>(shape[part])) {
                if (name === '_count') {
                    guarded[part][name] = this.guardCount(value, modelName, guard);
                    continue;
                }
                const relation = this.graph.relation(modelName, name);
                if (!relation || !value) continue;
                const nested = value === true ? {} : this.guardShape(value, relation.type, guard);
                const where = relation.isList ? guard(relation.type, true) : undefined;
                if (where) nested.where = nested.where ? { AND: [nested.where, where] } : where;
                guarded[part][name] = Object.keys(nested).length > 0 ? nested : true;
            }
        }
        return guarded;
    }

    /** 훅이 넣은 `_count`. 볼 수 없는 행의 개수도 알려 주지 않는다. `true` 는 모든 목록 관계를 센다. */
    private guardCount(value: any, modelName: string, guard: RelationGuard): any {
        const lists = [...(this.graph.fields(modelName) ?? [])]
            .filter(([, field]) => field.kind === 'object' && field.isList)
            .map(([name]) => [name, true] as const);
        const select = value === true ? Object.fromEntries(lists) : value?.select;
        if (!select || Object.keys(select).length === 0) return value;
        return {
            ...(value === true ? {} : value),
            ...this.guardShape({ select }, modelName, guard),
        };
    }

    /** 단일 관계로 돌아온 루트 모델의 행이 `scope` 밖이면 null 로 바꾼다. */
    async hideOutOfScope(req: Request, data: any): Promise<void> {
        const scope = await this.scope(req);
        if (!scope || !this.policy.hasSchema) return;
        // `primaryKey` 옵션의 필드는 비어 있을 수 있으므로 스키마의 키로 비교한다. 훅이 그 키를 빼고
        // 골랐을 때만 `primaryKey` 로 대신하고, 그것도 없으면 확인할 수 없으므로 감춘다.
        const keySets = [this.graph.primaryKeys(this.modelName), [this.primaryKey]].filter(
            (keys) => keys.length > 0 && keys.every((key) => this.graph.field(this.modelName, key)),
        );
        const identify = (row: any, keys: string[]): string | undefined =>
            keys.some((key) => row[key] === undefined || row[key] === null)
                ? undefined
                : JSON.stringify([keys, keys.map((key) => String(row[key]))]);
        const found: { holder: any; name: string; id: string | undefined }[] = [];
        const wanted = new Map<string, Where>();
        const visit = (value: any, modelName: string): void => {
            if (Array.isArray(value)) return value.forEach((row) => visit(row, modelName));
            if (!value || typeof value !== 'object') return;
            for (const [name, child] of Object.entries<any>(value)) {
                const relation = this.graph.relation(modelName, name);
                if (!relation || !child) continue;
                if (!relation.isList && this.graph.sameModel(relation.type, this.modelName)) {
                    const keys = keySets.find((set) => identify(child, set) !== undefined);
                    const id = keys && identify(child, keys);
                    if (keys && id !== undefined) {
                        wanted.set(id, Object.fromEntries(keys.map((key) => [key, child[key]])));
                    }
                    found.push({ holder: value, name, id });
                }
                visit(child, relation.type);
            }
        };
        visit(data, this.modelName);
        if (found.length === 0) return;

        const rows = [...wanted.values()];
        const select = Object.fromEntries(keySets.flat().map((key) => [key, true]));
        const allowed = new Set<string | undefined>();
        for (let start = 0; start < rows.length; start += SCOPE_CHECK_BATCH) {
            const batch = rows.slice(start, start + SCOPE_CHECK_BATCH);
            const visible: any[] = await this.model.findMany({
                where: { AND: [{ OR: batch }, scope] },
                select,
            });
            for (const row of visible) {
                for (const keys of keySets) allowed.add(identify(row, keys));
            }
        }
        for (const { holder, name, id } of found) {
            if (id === undefined || !allowed.has(id)) holder[name] = null;
        }
    }

    private buildShape(params: CrudQueryParams): { select?: any; include?: any } {
        const includes = params.include?.length
            ? PrismaQueryBuilder.buildIncludeOptions(params.include)
            : undefined;
        if (!params.select?.length) return includes ? { include: includes } : {};
        const select = PrismaQueryBuilder.buildSelectOptions(params.select);
        this.addIdentity(select, this.modelName);
        select[this.primaryKey] = true;
        this.mergeIncludes(select, includes ?? {});
        return { select };
    }

    /** `select=author.name&include=author.posts` — 고른 필드는 그대로 두고 관계만 보탠다. */
    private mergeIncludes(select: Record<string, any>, includes: Record<string, any>): void {
        for (const [name, value] of Object.entries(includes)) {
            const chosen = select[name];
            if (chosen === undefined || chosen === true) select[name] = value;
            else if (chosen.select && value.include)
                this.mergeIncludes(chosen.select, value.include);
        }
    }

    private addIdentity(select: Record<string, any>, modelName: string): void {
        for (const key of this.graph.primaryKeys(modelName)) select[key] = true;
        if (this.policy.isKeyedRoot(modelName)) select[this.primaryKey] = true;
        for (const [name, value] of Object.entries(select)) {
            const relation = this.graph.relation(modelName, name);
            if (relation && value?.select) this.addIdentity(value.select, relation.type);
        }
    }

    /** 응답 `included` 에 넣을 관계 경로 */
    includedPaths(params: CrudQueryParams): string[] {
        const selected = params.select ? this.policy.selectedRelations(params.select) : [];
        return [...new Set([...(params.include ?? []), ...selected])];
    }

    /** 요청자의 범위 조건. 조건을 만들지 못하면 전체를 내주지 않고 실패한다. */
    scope(req: Request): Promise<Where | undefined> {
        const cached = this.scopes.get(req);
        if (cached) return cached;
        const scope = this.resolveScope(req);
        this.scopes.set(req, scope);
        return scope;
    }

    private async resolveScope(req: Request): Promise<Where | undefined> {
        if (!this.options.scope) return undefined;
        const scope = await this.options.scope(req);
        if (!scope || typeof scope !== 'object' || Array.isArray(scope) || hasUndefined(scope)) {
            throw new Error('CRUD scope() must return a where condition without undefined values');
        }
        return scope as Where;
    }

    /** 한 행을 가리키는 where. 추가 조건은 AND 로 붙여 기본 키 조건을 덮어쓰지 못하게 한다. */
    whereId(id: unknown, ...conditions: (Where | undefined)[]): Where {
        const extra = conditions.filter((condition) => condition !== undefined);
        return { [this.primaryKey]: id, ...(extra.length > 0 && { AND: extra }) };
    }

    /** 삭제되지 않은 행만 (소프트 삭제가 꺼져 있으면 조건 없음) */
    get aliveCondition(): Where | undefined {
        return this.softDeleteField ? { [this.softDeleteField]: null } : undefined;
    }

    /** `?include_deleted=true` 를 읽고, 허용되지 않은 요청이면 403. */
    includesDeleted(req: Request): boolean {
        if (!this.softDeleteField || req.query.include_deleted !== 'true') return false;
        const { allowIncludeDeleted = false } = this.options.softDelete ?? {};
        const allowed =
            typeof allowIncludeDeleted === 'function'
                ? allowIncludeDeleted(req)
                : allowIncludeDeleted;
        if (allowed !== true) {
            throw new CrudClientError(
                'include_deleted is not allowed',
                403,
                ERROR_CODES.OPERATION_NOT_ALLOWED,
                { parameter: 'include_deleted' },
            );
        }
        return true;
    }

    notFound(): CrudClientError {
        return new CrudClientError(`${this.modelName} not found`, 404, ERROR_CODES.NOT_FOUND);
    }

    deleted(): CrudClientError {
        return new CrudClientError(
            `${this.modelName} has been deleted`,
            410,
            ERROR_CODES.RESOURCE_DELETED,
        );
    }

    alreadyActive(): CrudClientError {
        return new CrudClientError(
            `${this.modelName} is already active (not deleted)`,
            409,
            'CONFLICT',
        );
    }

    relationNotFound(name: string): CrudClientError {
        return new CrudClientError(
            `Relationship '${name}' not found`,
            404,
            ERROR_CODES.RELATIONSHIP_NOT_FOUND,
        );
    }

    /** id 를 글자로 견줄 때 쓰는 표기. UUID 컬럼은 대소문자를 가리지 않는다. */
    idText(id: unknown): string {
        const isUuid = this.graph.field(this.modelName, this.primaryKey)?.nativeType === 'Uuid';
        return isUuid ? String(id).toLowerCase() : String(id);
    }

    /**
     * before 훅을 부르기 전에, 요청자가 손댈 수 없는 행이면 거부한다 — 훅이 파일 삭제나 외부 호출을
     * 할 수 있다. 저장은 같은 조건을 다시 걸므로 이 검사와 저장 사이의 변화도 안전하다.
     *
     * `/atomic` 은 없는 행도 범위 밖의 행도 여기서 거부하지 않는다. 둘 다 훅을 건너뛰고 저장할 때 404 다.
     * 앞선 작업이 만드는 행이면 훅을 부른다. 그 id 가 이미 있으면 만드는 작업이 어차피 실패하므로 부르지 않는다.
     *
     * @param created `/atomic` 의 앞선 작업들이 만드는 id. 개별 라우트면 undefined.
     * @returns before 훅을 불러도 되는가. false 인데 훅이 있다면 저장할 때 404 로 끝내야 한다.
     */
    async assertReachable(
        id: unknown,
        scope: Where | undefined,
        wanted: 'alive' | 'deleted',
        created?: ReadonlySet<string>,
    ): Promise<boolean> {
        const field = this.softDeleteField;
        if (!scope && !field) return true;
        const row = await this.model.findFirst({ where: this.whereId(id, scope) });
        if (!row && !created) throw this.notFound();
        if (!row) {
            if (!scope) return true;
            if (!created?.has(this.idText(id))) return false;
            return !(await this.model.findFirst({ where: this.whereId(id) }));
        }
        if (!field) return true;
        if (wanted === 'alive' && row[field]) throw this.deleted();
        if (wanted === 'deleted' && !row[field]) throw this.alreadyActive();
        return true;
    }

    /**
     * 조건부 쓰기가 행을 찾지 못했을 때(P2025) 그 까닭을 밝힌다.
     * 범위 안에 없으면 404, 삭제된 행이면 410, 행이 멀쩡하면 원래 오류(관계 대상 없음 등).
     */
    async explainMiss(error: any, id: unknown, scope: Where | undefined): Promise<unknown> {
        if (error?.code !== 'P2025') return error;
        const row = await this.model.findFirst({ where: this.whereId(id, scope) });
        if (!row) return this.notFound();
        return this.softDeleteField && row[this.softDeleteField] ? this.deleted() : error;
    }

    /**
     * show 와 관계 읽기가 함께 쓰는 단일 행 조회: 소프트 삭제 → `beforeShow` → `scope`.
     * @param relation 함께 불러올 관계 (관계 라우트)
     */
    async findForShow(
        req: Request,
        id: unknown,
        shape: { select?: any; include?: any },
        relation?: string,
    ): Promise<any> {
        const { softDeleteField } = this;
        const hidesDeleted = softDeleteField !== undefined && !this.includesDeleted(req);
        let find: any = { where: this.whereId(id), ...shape };
        find = (await this.options.hooks?.beforeShow?.(find, req)) || find;
        if (relation !== undefined) {
            // 훅이 관계 조건을 적었다면 그대로 두고, 빠져 있을 때만 채운다.
            const key = find.select ? 'select' : 'include';
            find[key] = { ...find[key], [relation]: find[key]?.[relation] || true };
        }
        find = this.guarded(find, await this.relationGuard(req));
        // 훅이 where 를 통째로 바꿔도 삭제 조건과 범위는 남는다.
        const scope = await this.scope(req);
        const within = (alive: Where | undefined): Where => ({
            AND: [find.where, alive, scope].filter((condition) => condition !== undefined),
        });

        const row = await this.model.findFirst({
            ...find,
            where: within(hidesDeleted ? { [softDeleteField]: null } : undefined),
        });
        if (row) return row;

        // 410 은 볼 수 있었던 행에만 알린다: 같은 조건에서 삭제 표시만 뒤집어 다시 찾는다.
        if (hidesDeleted) {
            const where = within({ [softDeleteField]: { not: null } });
            if (await this.model.findFirst({ where })) throw this.deleted();
        }
        throw this.notFound();
    }
}
