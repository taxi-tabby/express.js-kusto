import type { ResponseSerializer } from '@lib/http/serialization/serializer';
import { ERROR_CODES } from '@lib/http/errors/errorCodes';
import { CrudClientError } from '@lib/crud/crudClientError';
import { ALLOW_ALL, type AllowList } from '@lib/crud/crudConstants';
import { CrudQueryParser, type CrudQueryParams } from '@lib/crud/crudHelpers';
import type { CrudModelGraph } from '@lib/crud/crudModelGraph';
import type { FieldTypeInfo } from '@lib/data/database/fieldTypeMap';

/** 정책을 정하는 CRUD 옵션 (전체 옵션 타입은 `ExpressRouter.CRUD`) */
export interface CrudFieldPolicyOptions {
    serialize?: ResponseSerializer<any>;
    serializeIncludes?: Record<string, ResponseSerializer<any>>;
    /** 적은 관계만 연다. 적지 않으면 `defaultIncludes` 만 열린다. */
    allowedIncludes?: AllowList;
    defaultIncludes?: string[];
    maxIncludeCount?: number;
    maxIncludeDepth?: number;
    allowedFilters?: string[];
    allowedSorts?: string[];
    /** 있기만 하면 된다: 루트 모델로 돌아오는 관계를 정렬에 쓰지 못하게 한다. */
    scope?: unknown;
}

type Condition = 'filter' | 'sort';

/** 어떤 위치에 적용할 serializer 하나 */
export interface AppliedSerializer {
    serializer: ResponseSerializer<any>;
    /** 목록 관계에 적은 항목이다 — 함수형이면 행이 아니라 배열을 받는다. */
    takesList: boolean;
}

/**
 * 클라이언트가 어떤 필드와 관계를 이름으로 부를 수 있는지 정하는 곳.
 *
 * 원칙: 응답에서 감춘 것은 조건으로도 쓸 수 없다. `filter[secret_start]=a` 의 결과 개수나
 * `sort=secret` 의 순서만으로 값을 알아낼 수 있기 때문이다. 관계는 `?include=` 로 볼 수 있는
 * 것만 필터 · 정렬 · select 로도 지나갈 수 있고, 그것은 서버가 적은 관계뿐이다. 서버가 `allowedFilters`/`allowedSorts` 를
 * 적었다면 그 목록만으로 판단한다.
 */
export class CrudFieldPolicy {
    constructor(
        readonly graph: CrudModelGraph,
        readonly modelName: string,
        readonly primaryKey: string,
        private readonly options: CrudFieldPolicyOptions,
    ) {}

    /** 스키마를 읽었는가. 못 읽었으면 존재 여부를 확인할 수 없다. */
    get hasSchema(): boolean {
        return this.graph.fields(this.modelName) !== undefined;
    }

    /** 루트 모델이고 `primaryKey` 가 실제 필드인가. 복합 키 모델에는 기본값 `id` 가 없다. */
    isKeyedRoot(modelName: string): boolean {
        return (
            this.graph.sameModel(modelName, this.modelName) &&
            this.graph.field(modelName, this.primaryKey) !== undefined
        );
    }

    /** 이 모델의 행에서 응답의 `id` 가 되는 필드. serializer 로 감출 수 없는 것은 이것뿐이다. */
    identityFields(modelName: string): string[] {
        return this.isKeyedRoot(modelName) ? [this.primaryKey] : this.graph.primaryKeys(modelName);
    }

    /** 루트에서 관계 경로를 따라간 모델. `''` 은 루트. */
    modelAt(path: string): string | undefined {
        if (path !== '') return this.graph.relationTarget(this.modelName, path);
        return this.hasSchema ? this.modelName : undefined;
    }

    /**
     * 그 위치의 리소스를 거르는 serializer 들.
     * 같은 모델에 걸린 모든 항목을 쓰고(한 경로에서 감춘 필드가 다른 경로로 새지 않게),
     * 정확한 경로의 항목은 마지막에 더한다. 그 항목이 `pick` 이면 보일 필드를 남김없이 적은
     * 것이므로 그것만 쓴다.
     */
    serializersFor(path: string): AppliedSerializer[] {
        const { serialize, serializeIncludes = {} } = this.options;
        const root = serialize ? [{ serializer: serialize, takesList: false }] : [];
        if (path === '') return root;
        const exact = Object.prototype.hasOwnProperty.call(serializeIncludes, path)
            ? serializeIncludes[path]
            : undefined;
        const own = exact ? [{ serializer: exact, takesList: this.isListRelation(path) }] : [];
        if (exact && typeof exact !== 'function' && 'pick' in exact) return own;
        const target = this.modelAt(path);
        if (!target) return own;
        const sameModel = Object.entries(serializeIncludes)
            .filter(([key]) => {
                const other = key === path ? undefined : this.modelAt(key);
                return other !== undefined && this.graph.sameModel(other, target);
            })
            .map(([key, serializer]) => ({
                serializer,
                takesList: this.isListRelation(key),
            }));
        const isRoot = this.graph.sameModel(target, this.modelName);
        return [...(isRoot ? root : []), ...sameModel, ...own];
    }

    private isListRelation(path: string): boolean {
        const segments = path.split('.');
        const name = segments.pop() ?? '';
        const model = this.modelAt(segments.join('.'));
        return model !== undefined && this.graph.relation(model, name)?.isList === true;
    }

    /**
     * 스키마 없이는 관계가 어느 모델로 가는지 몰라, 적히지 않은 경로에서 무엇이 새는지 알 수 없다.
     * serializer 를 쓰는 라우터라면 항목이 적힌 경로만 연다.
     */
    private isUnguarded(path: string): boolean {
        const { serialize, serializeIncludes } = this.options;
        if (this.hasSchema || (!serialize && !serializeIncludes)) return false;
        const segments = path.split('.');
        return segments.some((_name, index) => {
            const prefix = segments.slice(0, index + 1).join('.');
            return !Object.prototype.hasOwnProperty.call(serializeIncludes ?? {}, prefix);
        });
    }

    /** 이 경로들 가운데 함수형 serializer 가 걸린 곳이 있는가. 함수에는 온전한 행을 줘야 한다. */
    hasFunctionSerializer(paths: string[]): boolean {
        return paths.some((path) =>
            this.serializersFor(path).some(({ serializer }) => typeof serializer === 'function'),
        );
    }

    /** 응답에 보이는 필드인가. 함수형 serializer 는 무엇을 감추는지 알 수 없어 'unknown'. */
    private visibility(path: string, field: string): 'visible' | 'hidden' | 'unknown' {
        const model = this.modelAt(path);
        if (path === '' && field === this.primaryKey) return 'visible';
        if (model && this.identityFields(model).includes(field)) return 'visible';
        let result: 'visible' | 'unknown' = 'visible';
        for (const { serializer } of this.serializersFor(path)) {
            if (typeof serializer === 'function') {
                result = 'unknown';
            } else if ('pick' in serializer && serializer.pick) {
                if (!(serializer.pick as readonly string[]).includes(field)) return 'hidden';
            } else if ('omit' in serializer && serializer.omit) {
                if ((serializer.omit as readonly string[]).includes(field)) return 'hidden';
            }
        }
        return result;
    }

    /** 관계 라우트와 관계 경로로 접근할 수 있는 관계인가 */
    isRelationExposed(path: string): boolean {
        const segments = path.split('.');
        const name = segments[segments.length - 1] ?? '';
        if (this.hasSchema && !this.modelAt(path)) return false;
        if (this.isUnguarded(path)) return false;
        if (!/^\w+$/.test(name) || name === '_count') return false;
        if (this.visibility(segments.slice(0, -1).join('.'), name) === 'hidden') return false;
        const open = this.openIncludes;
        return !open || CrudQueryParser.isIncludePathAllowed(path, open);
    }

    /** 열린 관계 경로. `undefined` 는 전부(`'all'`). 언제나 함께 싣는 관계는 이미 보이므로 포함한다. */
    private get openIncludes(): string[] | undefined {
        const { allowedIncludes = [], defaultIncludes = [] } = this.options;
        if (allowedIncludes === ALLOW_ALL) return undefined;
        return [...allowedIncludes, ...defaultIncludes];
    }

    /** 파싱된 쿼리 전체를 검사한다. 위반은 400 (`CrudClientError`). */
    enforce(params: CrudQueryParams): void {
        this.checkIncludes(params.include);
        if (params.select) this.checkSelect(params.select);
        if (params.sort) {
            for (const { field } of params.sort) this.checkCondition('sort', field);
        }
        if (params.filter) this.checkFilters(params.filter);
    }

    private checkFilters(filters: Record<string, unknown>): void {
        for (const [path, conditions] of Object.entries(filters)) {
            if (path === '_or' && Array.isArray(conditions)) {
                conditions.forEach((group) => this.checkFilters(group));
            } else {
                this.checkCondition('filter', path);
            }
        }
    }

    private checkIncludes(includes: string[] | undefined): void {
        const allowed = this.openIncludes;
        CrudQueryParser.validateIncludes(includes, {
            ...(this.options.maxIncludeCount !== undefined && {
                maxCount: this.options.maxIncludeCount,
            }),
            ...(this.options.maxIncludeDepth !== undefined && {
                maxDepth: this.options.maxIncludeDepth,
            }),
            ...(allowed && { allowed }),
        });
        for (const path of includes ?? []) {
            if (this.hasSchema ? !this.modelAt(path) : this.isUnguarded(path)) {
                throw new CrudClientError(
                    `Include path not allowed: "${path}"`,
                    400,
                    ERROR_CODES.INCLUDE_NOT_ALLOWED,
                    { parameter: 'include' },
                );
            }
        }
    }

    /** `select` 로 지나가는 관계 경로들. `select=comments.author.name` → `comments.author` */
    selectedRelations(select: string[]): string[] {
        const relations = new Set<string>();
        for (const path of select) {
            const parent = path.split('.').slice(0, -1).join('.');
            const relation = this.modelAt(path) !== undefined ? path : parent;
            if (relation) relations.add(relation);
        }
        return [...relations];
    }

    private checkSelect(select: string[]): void {
        const { maxIncludeDepth, maxIncludeCount } = this.options;
        const limited = this.openIncludes ?? maxIncludeDepth ?? maxIncludeCount;
        const reject = (path: string) =>
            new CrudClientError(
                `Field "${path}" cannot be selected`,
                400,
                ERROR_CODES.INVALID_QUERY_PARAMS,
                { parameter: 'select' },
            );
        // 스키마 없이는 이름이 관계인지 알 수 없다. 관계를 전부 연 것이 아니면 우회로를 열지 않는다.
        if (!this.hasSchema && limited !== undefined) throw reject(select.join(','));
        this.checkIncludes(this.selectedRelations(select));
        for (const path of select) {
            const segments = path.split('.');
            const field = segments.pop() ?? '';
            const model = this.modelAt(segments.join('.'));
            const known = this.hasSchema ? model && this.graph.field(model, field) : /^\w+$/;
            if (!known || !/^\w+$/.test(field) || field === '_count') throw reject(path);
        }
    }

    private checkCondition(kind: Condition, rawPath: string): void {
        const option = kind === 'filter' ? 'allowedFilters' : 'allowedSorts';
        const code = kind === 'filter' ? ERROR_CODES.INVALID_FILTER : ERROR_CODES.INVALID_SORT;
        const verb = kind === 'filter' ? 'Filtering' : 'Sorting';
        const path = kind === 'sort' ? rawPath.replace(/^relationships\./, '') : rawPath;
        const reject = (reason = 'is not allowed') =>
            new CrudClientError(`${verb} by "${path}" ${reason}`, 400, code, { parameter: kind });

        const allowed = this.options[option];
        if (allowed) {
            if (!allowed.includes(path)) throw reject();
            return;
        }

        const segments = path.split('.');
        if (!segments.every((name) => /^\w+$/.test(name) && name !== '_count')) throw reject();
        const last = segments.length - 1;
        segments.forEach((name, index) => {
            const parent = segments.slice(0, index).join('.');
            const visibility = this.visibility(parent, name);
            if (visibility === 'unknown') {
                throw reject(
                    `requires the ${option} option because the response serializer is a function`,
                );
            }
            // 감춘 필드와 없는 필드는 같은 문장으로 거부한다 — 존재 여부도 알리지 않는다.
            if (visibility === 'hidden') throw reject();
            if (index < last) {
                const relationPath = segments.slice(0, index + 1).join('.');
                if (!this.isRelationExposed(relationPath)) throw reject();
                return;
            }
            if (!this.hasSchema) return;
            const model = this.modelAt(parent);
            const field = model && this.graph.field(model, name);
            if (!field || field.kind === 'object' || field.kind === 'unsupported') throw reject();
            if (kind === 'sort') this.checkSortable(parent, field, reject);
        });
        const { maxIncludeDepth } = this.options;
        if (maxIncludeDepth !== undefined && last > maxIncludeDepth) throw reject();
    }

    /** Prisma 는 목록 관계를 지나는 정렬과 목록 · Json 값 정렬을 받지 않는다. */
    private checkSortable(
        parent: string,
        field: { isList: boolean; type: string },
        reject: () => CrudClientError,
    ): void {
        let model: string | undefined = this.modelName;
        for (const name of parent ? parent.split('.') : []) {
            const relation: FieldTypeInfo | undefined =
                model === undefined ? undefined : this.graph.relation(model, name);
            if (!relation || relation.isList) throw reject();
            // 범위 밖의 행이 순서로 드러난다.
            if (this.options.scope && this.graph.sameModel(relation.type, this.modelName)) {
                throw reject();
            }
            model = relation.type;
        }
        if (field.isList || field.type === 'Json') throw reject();
    }
}
