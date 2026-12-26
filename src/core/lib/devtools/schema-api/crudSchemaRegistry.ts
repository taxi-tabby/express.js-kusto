import {
    CrudSchemaInfo,
    SchemaApiResponse,
    AllSchemasResponse,
    PrismaFieldMetadata,
    PrismaModelInfo,
    PrismaRelationInfo,
} from '@lib/devtools/schema-api/crudSchemaTypes';
import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import {
    ALLOW_ALL,
    CRUD_ACTIONS_WITH_RECOVER,
    type AllowList,
    type CrudAction,
} from '@lib/crud/crudConstants';
import { isDevelopmentEnvironment } from '@lib/config/environmentLoader';
import { createPaginationCursor } from '@ext/util';
import { log } from '@ext/winston';

/** `router.CRUD()` 옵션 가운데 Schema API 가 보여 주는 것 */
export interface CrudRegistrationOptions {
    only?: readonly CrudAction[];
    except?: readonly CrudAction[];
    primaryKey?: string;
    includeMerge?: boolean;
    softDelete?: { enabled: boolean; field: string };
    allowedFilters?: readonly string[];
    allowedSorts?: readonly string[];
    allowedIncludes?: AllowList;
    defaultIncludes?: readonly string[];
    allowedAttributes?: AllowList;
    serialize?: unknown;
    middleware?: Record<string, unknown>;
    validation?: Record<string, unknown>;
    hooks?: Record<string, unknown>;
}

interface CrudRegistration {
    databaseName: string;
    modelName: string;
    basePath: () => string;
    enabledActions: string[];
    options: CrudRegistrationOptions;
    createdAt: Date;
}

const TYPEORM_TYPES: Record<string, string> = {
    String: 'varchar',
    Int: 'int',
    BigInt: 'bigint',
    Float: 'float',
    Decimal: 'decimal',
    Boolean: 'boolean',
    DateTime: 'timestamp',
    Json: 'json',
    Bytes: 'blob',
};

const TYPEORM_REFERENTIAL_ACTIONS: Record<string, string> = {
    Cascade: 'CASCADE',
    Restrict: 'RESTRICT',
    NoAction: 'NO ACTION',
    SetNull: 'SET NULL',
    SetDefault: 'DEFAULT',
};

const NO_CASCADE = {
    insert: false,
    update: false,
    remove: false,
    softRemove: false,
    recover: false,
};

/**
 * CRUD 스키마 정보를 모아 Schema API 에 제공하는 레지스트리 (개발 모드 전용).
 *
 * `CRUD()` 등록과 분석기 준비는 순서가 정해져 있지 않다. 그래서 둘을 따로 모아 두고 조회할 때
 * 합친다 — 등록이 먼저 와도 잃지 않고, 라우터가 마운트된 뒤의 실제 경로를 쓴다.
 */
export class CrudSchemaRegistry {
    private static instance: CrudSchemaRegistry;
    private registrations: CrudRegistration[] = [];
    private analyzers: Map<string, PrismaSchemaAnalyzer> = new Map();

    private constructor() {}

    public static getInstance(): CrudSchemaRegistry {
        if (!CrudSchemaRegistry.instance) {
            CrudSchemaRegistry.instance = new CrudSchemaRegistry();
        }
        return CrudSchemaRegistry.instance;
    }

    /** 개발 환경이면서 ENABLE_SCHEMA_API=true 일 때만 켜진다 — 이 티어의 유일한 활성화 판정. */
    public isSchemaApiEnabled(): boolean {
        return isDevelopmentEnvironment() && process.env.ENABLE_SCHEMA_API === 'true';
    }

    /** 데이터베이스의 모든 모델을 조회할 수 있게 한다. */
    public autoRegisterAllModels(
        analyzer: PrismaSchemaAnalyzer,
        databaseName: string = analyzer.getDatabaseName(),
    ): void {
        if (!this.isSchemaApiEnabled()) return;
        this.analyzers.set(databaseName, analyzer);
    }

    /**
     * `CRUD()` 가 만든 라우트를 등록한다. 분석기가 아직 없어도 된다.
     * @param basePath 라우터가 마운트된 경로. `CRUD()` 시점에는 아직 모르므로 함수로 넘기면 조회할 때 읽는다.
     */
    public registerSchema(
        databaseName: string,
        modelName: string,
        basePath: string | (() => string),
        options: CrudRegistrationOptions = {},
        analyzer?: PrismaSchemaAnalyzer,
    ): void {
        if (!this.isSchemaApiEnabled()) return;
        if (analyzer) this.autoRegisterAllModels(analyzer, databaseName);
        const enabledActions = options.only
            ? [...options.only]
            : CRUD_ACTIONS_WITH_RECOVER.filter((action) => !options.except?.includes(action));
        this.registrations.push({
            databaseName,
            modelName,
            basePath: typeof basePath === 'string' ? () => basePath : basePath,
            enabledActions,
            options: { ...options },
            createdAt: new Date(),
        });
    }

    public getAllSchemas(): SchemaApiResponse<AllSchemasResponse> {
        const schemas = this.collectSchemas();
        const autoRegistered = schemas.filter((schema) => schema.isAutoRegistered).length;
        return this.respond(
            {
                schemas,
                models: Array.from(new Set(schemas.map((schema) => schema.model))),
                databases: Array.from(new Set(schemas.map((schema) => schema.databaseName))),
                totalSchemas: schemas.length,
                environment: process.env.NODE_ENV || 'unknown',
                registrationStats: {
                    autoRegistered,
                    manualRegistered: schemas.length - autoRegistered,
                    total: schemas.length,
                },
            },
            schemas.length,
        );
    }

    public getSchema(databaseName: string, modelName: string): SchemaApiResponse<CrudSchemaInfo> {
        return this.respond(this.requireSchema(databaseName, modelName));
    }

    public getSchemasByDatabase(databaseName: string): SchemaApiResponse<CrudSchemaInfo[]> {
        return this.respondList((schema) => schema.databaseName === databaseName);
    }

    /** `CRUD()` 가 없는 모델 */
    public getAutoRegisteredSchemas(): SchemaApiResponse<CrudSchemaInfo[]> {
        return this.respondList((schema) => schema.isAutoRegistered === true);
    }

    /** `CRUD()` 로 등록한 모델 */
    public getManualRegisteredSchemas(): SchemaApiResponse<CrudSchemaInfo[]> {
        return this.respondList((schema) => !schema.isAutoRegistered);
    }

    public hasSchema(databaseName: string, modelName: string): boolean {
        return this.findSchema(databaseName, modelName) !== undefined;
    }

    public hasModelInAnyDatabase(modelName: string): boolean {
        return Array.from(this.analyzers.values()).some((analyzer) => analyzer.hasModel(modelName));
    }

    public getRegisteredModelNames(): string[] {
        return this.collectSchemas().map((schema) => schema.modelName);
    }

    public getSchemaCount(): number {
        return this.collectSchemas().length;
    }

    /** TypeORM 호환 형식. 모델까지 주면 엔티티 하나, 아니면 목록(데이터베이스로 좁힐 수 있다). */
    public getTypeOrmCompatibleSchema(databaseName?: string, modelName?: string): any {
        const timestamp = new Date().toISOString();
        if (databaseName && modelName) {
            const schema = this.requireSchema(databaseName, modelName);
            return {
                data: this.toTypeOrmEntity(schema),
                metadata: { timestamp, affectedCount: 1 },
            };
        }

        this.assertEnabled();
        const schemas = this.collectSchemas().filter(
            (schema) => !databaseName || schema.databaseName === databaseName,
        );
        const databaseStats: Record<string, number> = {};
        for (const schema of schemas) {
            databaseStats[schema.databaseName] = (databaseStats[schema.databaseName] ?? 0) + 1;
        }
        return {
            data: schemas.map((schema) => this.toTypeOrmEntity(schema)),
            metadata: {
                timestamp,
                affectedCount: schemas.length,
                totalDatabases: Object.keys(databaseStats).length,
                databaseStats,
                databases: Object.keys(databaseStats),
                pagination: {
                    type: 'offset',
                    total: schemas.length,
                    page: 1,
                    pages: 1,
                    offset: schemas.length,
                    nextCursor: createPaginationCursor(schemas.length),
                },
            },
        };
    }

    /** 모든 등록을 지운다 (테스트용) */
    public clearAllSchemas(): void {
        this.registrations = [];
        this.analyzers.clear();
    }

    /** 등록된 스키마를 로그로 남긴다 (디버깅용) */
    public debugRegisteredSchemas(): void {
        const names = (isAuto: boolean) =>
            this.collectSchemas()
                .filter((schema) => Boolean(schema.isAutoRegistered) === isAuto)
                .map((schema) => `${schema.databaseName}.${schema.modelName}`);
        log.Debug('Registered CRUD schemas', { manual: names(false), auto: names(true) });
    }

    private assertEnabled(): void {
        if (!this.isSchemaApiEnabled()) {
            throw new Error('스키마 API는 개발 환경에서만 사용할 수 있습니다.');
        }
    }

    private respond<T>(data: T, total?: number): SchemaApiResponse<T> {
        this.assertEnabled();
        return {
            success: true,
            data,
            meta: {
                ...(total !== undefined ? { total } : {}),
                timestamp: new Date(),
                environment: process.env.NODE_ENV || 'unknown',
            },
        };
    }

    private respondList(
        matches: (schema: CrudSchemaInfo) => boolean,
    ): SchemaApiResponse<CrudSchemaInfo[]> {
        const schemas = this.collectSchemas().filter(matches);
        return this.respond(schemas, schemas.length);
    }

    private findSchema(databaseName: string, modelName: string): CrudSchemaInfo | undefined {
        const name = this.analyzers.get(databaseName)?.getModel(modelName)?.name;
        return this.collectSchemas().find(
            (schema) => schema.databaseName === databaseName && schema.modelName === name,
        );
    }

    private requireSchema(databaseName: string, modelName: string): CrudSchemaInfo {
        this.assertEnabled();
        const schema = this.findSchema(databaseName, modelName);
        if (!schema) throw new Error(`스키마를 찾을 수 없습니다: ${databaseName}.${modelName}`);
        return schema;
    }

    /** 모델마다 `CRUD()` 등록을, 없으면 구조만 담은 항목을 만든다. */
    private collectSchemas(): CrudSchemaInfo[] {
        const schemas: CrudSchemaInfo[] = [];
        for (const [databaseName, analyzer] of this.analyzers) {
            for (const model of analyzer.getAllModels()) {
                // 같은 경로의 재등록은 마지막 것만 남긴다.
                const byPath = new Map<string, CrudRegistration>();
                for (const registration of this.registrations) {
                    if (
                        registration.databaseName === databaseName &&
                        analyzer.getModel(registration.modelName) === model
                    ) {
                        byPath.set(registration.basePath(), registration);
                    }
                }
                if (byPath.size === 0) {
                    schemas.push(this.toSchemaInfo(databaseName, analyzer, model));
                }
                for (const registration of byPath.values()) {
                    schemas.push(this.toSchemaInfo(databaseName, analyzer, model, registration));
                }
            }
        }
        return schemas;
    }

    private toSchemaInfo(
        databaseName: string,
        analyzer: PrismaSchemaAnalyzer,
        model: PrismaModelInfo,
        registration?: CrudRegistration,
    ): CrudSchemaInfo {
        const options = registration?.options ?? {};
        const keyField = analyzer.getPrimaryKeyField(model.name);
        const primaryKey = options.primaryKey ?? keyField?.name ?? 'id';
        const visible = registration ? visibleFields(model, options.serialize) : [];
        return {
            databaseName,
            modelName: model.name,
            basePath: registration?.basePath() ?? '',
            primaryKey,
            primaryKeyType:
                model.fields.find((field) => field.name === primaryKey)?.jsType ?? 'string',
            enabledActions: registration?.enabledActions ?? [],
            model,
            options: {
                softDelete: options.softDelete,
                includeMerge: options.includeMerge,
                allowedFilters: [...(options.allowedFilters ?? visible)],
                allowedSorts: [...(options.allowedSorts ?? visible)],
                allowedIncludes:
                    options.allowedIncludes === ALLOW_ALL
                        ? model.relations.map((relation) => relation.name)
                        : [
                              ...new Set([
                                  ...(options.allowedIncludes ?? []),
                                  ...(options.defaultIncludes ?? []),
                              ]),
                          ],
                allowedAttributes:
                    options.allowedAttributes === ALLOW_ALL
                        ? analyzer.getUpdatableFields(model.name).map((field) => field.name)
                        : [...(options.allowedAttributes ?? [])],
                middleware: describeHandlers(options.middleware),
                validation: options.validation,
                hooks: describeHooks(options.hooks),
            },
            createdAt: registration?.createdAt ?? new Date(),
            ...(registration ? {} : { isAutoRegistered: true }),
        };
    }

    private toTypeOrmEntity(schema: CrudSchemaInfo): any {
        const { model } = schema;
        const analyzer = this.analyzers.get(schema.databaseName);
        const columns = model.fields
            .filter((field) => !field.relationName)
            .map((field) => toTypeOrmColumn(field, analyzer?.getEnumValues(field.type)));
        return {
            entityName: model.name,
            tableName: model.dbName ?? model.name,
            targetName: model.name,
            databaseName: schema.databaseName,
            primaryKeys: columns
                .filter((column) => column.isPrimary)
                .map(({ name, databaseName, type, isGenerated, generationStrategy }) => ({
                    name,
                    databaseName,
                    type,
                    isGenerated,
                    generationStrategy,
                })),
            columns,
            relations: model.relations.map((relation) => toTypeOrmRelation(relation, model.name)),
            indices: model.indexes.map((index) => ({
                name: `IDX_${model.name.toUpperCase()}_${index.fields.join('_').toUpperCase()}`,
                columns: index.fields,
                isUnique: index.type === 'unique',
            })),
            checks: [],
            uniques: model.uniqueConstraints.map((constraint) => ({
                name: `UQ_${model.name.toUpperCase()}_${constraint.fields.join('_').toUpperCase()}`,
                columns: constraint.fields,
            })),
            foreignKeys: [],
            synchronize: true,
            withoutRowid: false,
            crudInfo: toCrudInfo(schema),
        };
    }
}

/**
 * 응답에 보이는 스칼라 필드 — CRUD 의 필드 정책과 같은 규칙이다. 기본 키는 언제나 보이고,
 * 함수형 serialize 는 무엇을 숨기는지 알 수 없어 나머지를 모두 뺀다.
 */
function visibleFields(model: PrismaModelInfo, serialize: unknown): string[] {
    const { pick, omit } = (serialize ?? {}) as { pick?: string[]; omit?: string[] };
    const isVisible = (name: string): boolean => {
        if (typeof serialize === 'function') return false;
        return pick ? pick.includes(name) : !omit?.includes(name);
    };
    return model.fields
        .filter((field) => !field.relationName && (field.isId || isVisible(field.name)))
        .map((field) => field.name);
}

function handlerName(handler: unknown): string {
    return typeof handler === 'function' ? handler.name || 'anonymous' : String(handler);
}

function describeHandlers(middleware: Record<string, unknown> = {}): Record<string, string[]> {
    const described: Record<string, string[]> = {};
    for (const [action, handlers] of Object.entries(middleware)) {
        if (Array.isArray(handlers)) described[action] = handlers.map(handlerName);
    }
    return described;
}

function describeHooks(hooks: Record<string, unknown> = {}): Record<string, string> {
    return Object.fromEntries(
        Object.entries(hooks)
            .filter(([, hook]) => hook !== undefined)
            .map(([name, hook]) => [name, handlerName(hook)]),
    );
}

function toTypeOrmColumn(field: PrismaFieldMetadata, enumValues: string[] | undefined) {
    const type = enumValues ? 'enum' : (TYPEORM_TYPES[field.type] ?? 'varchar');
    const isNumeric = field.type === 'Int' || field.type === 'BigInt';
    return {
        name: field.name,
        databaseName: field.dbName ?? field.name,
        type,
        jsType: field.jsType,
        isPrimary: field.isId,
        isGenerated: field.isGenerated,
        generationStrategy: field.isGenerated && isNumeric ? 'increment' : undefined,
        isNullable: field.isOptional,
        isArray: field.isList,
        length: '',
        zerofill: false,
        unsigned: false,
        metadata: {
            type,
            jsType: field.jsType,
            isEnum: enumValues !== undefined,
            enumValues,
            isNullable: field.isOptional,
            isPrimary: field.isId,
            isGenerated: field.isGenerated,
            length: '',
        },
        ...(enumValues ? { enum: enumValues } : {}),
    };
}

function toTypeOrmRelation(relation: PrismaRelationInfo, modelName: string) {
    const isManyToMany = relation.type === 'many-to-many';
    const isOwner = Boolean(relation.fields?.length);
    // 적지 않은 참조 동작은 Prisma 의 기본값이다.
    const onDelete = relation.onDelete ?? (relation.isOptional ? 'SetNull' : 'Restrict');
    return {
        name: relation.name,
        type: relation.type,
        target: relation.model,
        inverseSide: relation.inverse,
        // 다대다의 조인 테이블은 이름순으로 앞선 모델이 A 열을 가진다.
        isOwner: isManyToMany ? modelName <= relation.model : isOwner,
        isLazy: false,
        isCascade: NO_CASCADE,
        onDelete: isOwner ? TYPEORM_REFERENTIAL_ACTIONS[onDelete] : undefined,
        onUpdate: isOwner ? TYPEORM_REFERENTIAL_ACTIONS[relation.onUpdate ?? 'Cascade'] : undefined,
        nullable: isOwner ? Boolean(relation.isOptional) : true,
        joinColumns: (relation.fields ?? []).map((name, index) => ({
            name,
            referencedColumnName: relation.references?.[index],
        })),
        joinTable: isManyToMany ? `_${relation.relationName}` : null,
    };
}

function toCrudInfo(schema: CrudSchemaInfo): any {
    const { basePath, enabledActions, model, options } = schema;
    const common = {
        controllerPath: basePath,
        entityName: model.name,
        allowedMethods: enabledActions.map((action) => (action === 'destroy' ? 'delete' : action)),
        allowedFilters: options.allowedFilters,
        allowedSorts: options.allowedSorts,
        allowedParams: options.allowedAttributes,
        allowedIncludes: options.allowedIncludes,
        availableEndpoints: endpointsOf(schema),
    };
    if (schema.isAutoRegistered) {
        return {
            ...common,
            isConfigured: false,
            routeSettings: {
                note: 'This model is auto-registered but not configured for CRUD operations',
                autoRegistered: true,
            },
            schemaStructure: {
                fields: model.fields.map(({ name, type, jsType, isOptional, isId, isUnique }) => ({
                    name,
                    type,
                    jsType,
                    isOptional,
                    isId,
                    isUnique,
                })),
                relations: model.relations.map(({ name, type, model: target }) => ({
                    name,
                    type,
                    model: target,
                })),
            },
        };
    }
    return {
        ...common,
        isConfigured: true,
        routeSettings: {
            softDelete: options.softDelete,
            includeMerge: options.includeMerge,
            middleware: options.middleware,
            validation: options.validation,
            hooks: options.hooks,
        },
    };
}

function endpointsOf({ basePath, enabledActions, primaryKey }: CrudSchemaInfo): string[] {
    const root = `/${basePath.replace(/^\/+|\/+$/g, '')}`;
    const item = `${root === '/' ? '' : root}/:${primaryKey}`;
    const endpoints: Record<string, string[]> = {
        index: [`GET ${root}`],
        show: [`GET ${item}`],
        create: [`POST ${root}`],
        update: [`PUT ${item}`, `PATCH ${item}`],
        destroy: [`DELETE ${item}`],
        recover: [`POST ${item}/recover`],
    };
    return enabledActions.flatMap((action) => endpoints[action] ?? []);
}
