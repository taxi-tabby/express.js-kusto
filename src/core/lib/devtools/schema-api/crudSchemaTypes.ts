/**
 * Prisma 기반 CRUD 스키마 API 타입 정의
 * Express.js 환경에서 개발 모드일 때만 사용되는 스키마 정보
 */

/**
 * 기본 CRUD 액션 목록 — 단일 진실 공급원은 @lib/crud/crudConstants 이며 여기서 re-export 한다.
 * (런타임 CRUD 엔진과 동일 어휘 공유. recover 는 소프트 삭제 활성 시에만 추가되는 액션.)
 */
export { CRUD_ACTIONS } from '@lib/crud/crudConstants';

/**
 * Prisma 필드 타입 매핑
 */
export const PRISMA_TYPE_MAPPING: Record<string, string> = {
    String: 'string',
    Int: 'number',
    BigInt: 'bigint',
    Float: 'number',
    Decimal: 'number',
    Boolean: 'boolean',
    DateTime: 'Date',
    Json: 'object',
    Bytes: 'Buffer',
};

/**
 * Prisma 필드 메타데이터
 */
export interface PrismaFieldMetadata {
    name: string;
    /** `@map` 으로 정한 실제 컬럼 이름 */
    dbName?: string | undefined;
    type: string;
    jsType: string;
    isOptional: boolean;
    isList: boolean;
    isId: boolean;
    isUnique: boolean;
    isReadOnly: boolean;
    /** 서버나 DB 가 값을 만드는 기본 키 */
    isGenerated: boolean;
    isUpdatedAt: boolean;
    hasDefaultValue?: boolean | undefined;
    relationName?: string | undefined;
    relationFromFields?: string[] | undefined;
    relationToFields?: string[] | undefined;
    documentation?: string | undefined;
    nativeType?: any; // @db.Uuid, @db.VarChar 등의 네이티브 타입 정보
}

/**
 * Prisma 관계 정보
 */
export interface PrismaRelationInfo {
    name: string;
    type: 'one-to-one' | 'one-to-many' | 'many-to-one' | 'many-to-many';
    model: string;
    /** 양쪽 필드를 잇는 관계 이름 */
    relationName?: string | undefined;
    /** 상대 모델에서 이 관계를 가리키는 필드 이름 */
    inverse?: string | undefined;
    isOptional?: boolean | undefined;
    /** 이 모델이 가진 외래 키 필드 */
    fields?: string[] | undefined;
    references?: string[] | undefined;
    /** 상대 모델의 기본 키 필드. 복합 키면 둘 이상이다. */
    targetPrimaryKey?: string[] | undefined;
    onDelete?: 'Cascade' | 'Restrict' | 'NoAction' | 'SetNull' | 'SetDefault' | undefined;
    onUpdate?: 'Cascade' | 'Restrict' | 'NoAction' | 'SetNull' | 'SetDefault' | undefined;
}

/**
 * Prisma 인덱스 정보
 */
export interface PrismaIndexInfo {
    name?: string | undefined;
    fields: string[];
    type?: 'unique' | 'normal' | 'fulltext' | undefined;
    map?: string | undefined;
}

/**
 * Prisma 모델 정보
 */
export interface PrismaModelInfo {
    name: string;
    dbName?: string | undefined;
    fields: PrismaFieldMetadata[];
    relations: PrismaRelationInfo[];
    indexes: PrismaIndexInfo[];
    primaryKey?:
        | {
              name?: string | undefined;
              fields: string[];
          }
        | undefined;
    uniqueConstraints: Array<{
        name?: string | undefined;
        fields: string[];
    }>;
    documentation?: string | undefined;
}

/**
 * CRUD 엔드포인트 정보
 */
export interface CrudEndpointInfo {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    action: 'index' | 'show' | 'create' | 'update' | 'destroy' | 'recover';
    description: string;
    requestSchema?: any;
    responseSchema?: any;
    middleware?: string[];
    validation?: {
        create?: any;
        update?: any;
        recover?: any;
    };
}

/**
 * CRUD 스키마 정보
 */
export interface CrudSchemaInfo {
    databaseName: string;
    modelName: string;
    /** 실제 마운트 경로. CRUD 라우트가 없는 모델은 빈 문자열. */
    basePath: string;
    primaryKey: string;
    primaryKeyType: string;
    enabledActions: string[];
    model: PrismaModelInfo;
    options: {
        softDelete?:
            | {
                  enabled: boolean;
                  field: string;
              }
            | undefined;
        includeMerge?: boolean | undefined;
        /** `?filter=` 에 쓸 수 있는 필드 */
        allowedFilters: string[];
        /** `?sort=` 에 쓸 수 있는 필드 */
        allowedSorts: string[];
        /** `?include=` 에 쓸 수 있는 관계 */
        allowedIncludes: string[];
        /** create/update 의 attributes 로 보낼 수 있는 필드 */
        allowedAttributes: string[];
        middleware?: Record<string, string[]> | undefined;
        validation?: Record<string, any> | undefined;
        hooks?: Record<string, string> | undefined;
    };
    createdAt: Date;
    isAutoRegistered?: boolean; // 자동 등록된 모델인지 표시
}

/**
 * 스키마 API 응답 형태
 */
export interface SchemaApiResponse<T = any> {
    success: boolean;
    data: T;
    meta?: {
        total?: number;
        page?: number;
        pageSize?: number;
        timestamp: Date;
        environment: string;
    };
}

/**
 * 전체 스키마 정보 응답
 */
export interface AllSchemasResponse {
    schemas: CrudSchemaInfo[];
    models: PrismaModelInfo[];
    databases: string[];
    totalSchemas: number;
    environment: string;
    registrationStats?: {
        autoRegistered: number;
        manualRegistered: number;
        total: number;
    };
}
