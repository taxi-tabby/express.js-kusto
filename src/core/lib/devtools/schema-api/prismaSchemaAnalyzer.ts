import { log } from '@ext/winston';
import {
    findPrismaModel,
    parsePrismaSchema,
    PrismaFieldSpec,
    PrismaModelSpec,
    PrismaSchemaSpec,
} from '@lib/data/database/prismaSchemaParser';
import {
    PrismaModelInfo,
    PrismaFieldMetadata,
    PrismaRelationInfo,
    PRISMA_TYPE_MAPPING,
} from '@lib/devtools/schema-api/crudSchemaTypes';

/** 모델 사이의 관계 필드 이름이 없을 때 Prisma 가 붙이는 이름 (`CategoryToPost`) */
function relationNameOf(model: PrismaModelSpec, field: PrismaFieldSpec): string {
    return field.relation?.name ?? [model.name, field.type].sort().join('To');
}

/**
 * Prisma 클라이언트를 분석해 모델 정보를 제공한다 (개발 모드 전용).
 *
 * 클라이언트의 런타임 데이터모델(`_runtimeDataModel`)에는 필드의 이름과 타입만 있고 목록 여부 ·
 * 필수 여부 · 기본 키 · enum 값이 없다. 그래서 클라이언트에 내장된 schema.prisma 원문을 해석한다.
 */
export class PrismaSchemaAnalyzer {
    private static instances: Map<string, PrismaSchemaAnalyzer> = new Map();
    private schema: PrismaSchemaSpec | undefined;
    private models: Map<string, PrismaModelInfo> | undefined;

    constructor(
        private readonly prismaClient: any,
        private readonly databaseName: string = 'unknown',
    ) {}

    public static getInstance(
        prismaClient: any,
        databaseName: string = 'default',
    ): PrismaSchemaAnalyzer {
        let instance = PrismaSchemaAnalyzer.instances.get(databaseName);
        if (!instance) {
            instance = new PrismaSchemaAnalyzer(prismaClient, databaseName);
            PrismaSchemaAnalyzer.instances.set(databaseName, instance);
        }
        return instance;
    }

    public getDatabaseName(): string {
        return this.databaseName;
    }

    public getAllModels(): PrismaModelInfo[] {
        return Array.from(this.getModels().values());
    }

    /** 모델 이름(`PostTag`)과 클라이언트 속성 이름(`postTag`)을 모두 받는다. */
    public getModel(modelName: string): PrismaModelInfo | null {
        const spec = findPrismaModel(this.getSchema(), modelName);
        return (spec && this.getModels().get(spec.name)) ?? null;
    }

    public hasModel(modelName: string): boolean {
        return this.getModel(modelName) !== null;
    }

    /** 기본 키 필드. 복합 키면 첫 번째 필드. */
    public getPrimaryKeyField(modelName: string): PrismaFieldMetadata | null {
        const model = this.getModel(modelName);
        const [first] = model?.primaryKey?.fields ?? [];
        return model?.fields.find((field) => field.name === first) ?? null;
    }

    /** 만들 때 반드시 보내야 하는 필드 */
    public getRequiredFields(modelName: string): PrismaFieldMetadata[] {
        return (this.getModel(modelName)?.fields ?? []).filter(isRequiredOnCreate);
    }

    public getUpdatableFields(modelName: string): PrismaFieldMetadata[] {
        return (this.getModel(modelName)?.fields ?? []).filter(
            (field) => !field.isId && !field.isUpdatedAt && !field.relationName,
        );
    }

    public getJsonFields(modelName: string): string[] {
        return (this.getModel(modelName)?.fields ?? [])
            .filter((field) => field.type === 'Json')
            .map((field) => field.name);
    }

    public isEnumType(type: string): boolean {
        return this.getSchema().enums.has(type);
    }

    public getEnumValues(type: string): string[] | undefined {
        return this.getSchema().enums.get(type);
    }

    /** 캐시를 비운다 (테스트용) */
    public clearCache(): void {
        this.schema = undefined;
        this.models = undefined;
    }

    private getSchema(): PrismaSchemaSpec {
        if (!this.schema) {
            const text: unknown = this.prismaClient?._engineConfig?.inlineSchema;
            if (typeof text !== 'string') {
                log.Warn(`Prisma client '${this.databaseName}' carries no schema to analyze`);
            }
            this.schema = parsePrismaSchema(typeof text === 'string' ? text : '');
        }
        return this.schema;
    }

    private getModels(): Map<string, PrismaModelInfo> {
        if (!this.models) {
            this.models = new Map();
            for (const spec of this.getSchema().models.values()) {
                this.models.set(spec.name, this.toModelInfo(spec));
            }
        }
        return this.models;
    }

    private toModelInfo(model: PrismaModelSpec): PrismaModelInfo {
        return {
            name: model.name,
            dbName: model.dbName,
            fields: model.fields.map((field) => this.toFieldMetadata(model, field)),
            relations: model.fields
                .filter((field) => field.kind === 'object')
                .map((field) => this.toRelationInfo(model, field)),
            indexes: model.uniqueFields.map((fields) => ({ fields, type: 'unique' as const })),
            primaryKey: model.primaryKey.length > 0 ? { fields: model.primaryKey } : undefined,
            uniqueConstraints: model.uniqueFields.map((fields) => ({ fields })),
            documentation: model.documentation,
        };
    }

    private toFieldMetadata(model: PrismaModelSpec, field: PrismaFieldSpec): PrismaFieldMetadata {
        const isId = model.primaryKey.includes(field.name);
        return {
            name: field.name,
            dbName: field.dbName,
            type: field.type,
            jsType:
                PRISMA_TYPE_MAPPING[field.type] ?? (field.kind === 'enum' ? 'string' : field.type),
            isOptional: !field.isRequired,
            isList: field.isList,
            isId,
            isUnique: field.isUnique,
            isReadOnly: false,
            isGenerated: isId && field.hasDefaultValue,
            isUpdatedAt: field.isUpdatedAt,
            hasDefaultValue: field.hasDefaultValue,
            relationName: field.kind === 'object' ? relationNameOf(model, field) : undefined,
            relationFromFields: field.relation?.fields,
            relationToFields: field.relation?.references,
            documentation: field.documentation,
            nativeType: field.nativeType,
        };
    }

    private toRelationInfo(model: PrismaModelSpec, field: PrismaFieldSpec): PrismaRelationInfo {
        const target = this.getSchema().models.get(field.type);
        const inverse = target?.fields.find(
            (candidate) =>
                candidate !== field &&
                candidate.kind === 'object' &&
                candidate.type === model.name &&
                relationNameOf(target, candidate) === relationNameOf(model, field),
        );
        let type: PrismaRelationInfo['type'];
        if (field.isList) type = inverse?.isList ? 'many-to-many' : 'one-to-many';
        else type = inverse?.isList ? 'many-to-one' : 'one-to-one';

        return {
            name: field.name,
            type,
            model: field.type,
            relationName: relationNameOf(model, field),
            inverse: inverse?.name,
            isOptional: !field.isRequired,
            fields: field.relation?.fields,
            references: field.relation?.references,
            targetPrimaryKey: target?.primaryKey,
            onDelete: field.relation?.onDelete as PrismaRelationInfo['onDelete'],
            onUpdate: field.relation?.onUpdate as PrismaRelationInfo['onUpdate'],
        };
    }
}

/** 관계 · 목록 · 선택 · 기본값 있는 필드는 보내지 않아도 된다. */
export function isRequiredOnCreate(field: PrismaFieldMetadata): boolean {
    return (
        !field.relationName &&
        !field.isList &&
        !field.isOptional &&
        !field.isGenerated &&
        !field.isUpdatedAt &&
        !field.hasDefaultValue
    );
}
