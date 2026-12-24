/**
 * `schema.prisma` 텍스트 파서 — 스키마에서 읽는 모든 사실의 단일 출처(SSOT).
 *
 * CRUD 필드 정책, 배열 연산자 검증, DB 주소 해석(서버와 CLI), provider 감지, Schema API 가
 * 저마다 정규식을 들고 있으면 서로 다르게 틀린다. 그래서 한 곳에서만 해석한다.
 *
 * 왜 런타임 데이터모델이 아니라 텍스트를 읽나:
 *   Prisma 7 의 `client._runtimeDataModel` 은 필드마다 `{name, kind, type}` 만 담고 isList ·
 *   필수 여부 · 기본값 · 기본 키를 담지 않는다. 스키마 파일은 dev 소스 트리와 dist 에 모두 있다.
 *
 * 순수 모듈: import 가 없고, 깨진 입력에서도 던지지 않는다(해석한 데까지만 돌려준다).
 */

export type PrismaFieldKind = 'scalar' | 'enum' | 'object' | 'unsupported';

export interface PrismaRelationSpec {
    /** `@relation("name")` / `@relation(name: "name")` */
    name?: string;
    /** 이 모델이 가진 외래 키 필드. 반대편(목록) 관계는 빈 배열이다. */
    fields: string[];
    references: string[];
    onDelete?: string;
    onUpdate?: string;
}

export interface PrismaFieldSpec {
    name: string;
    /** 스칼라 이름, enum 이름, 또는 관계 대상 모델 이름 */
    type: string;
    kind: PrismaFieldKind;
    isList: boolean;
    /** `?` 가 붙지 않은 필드 */
    isRequired: boolean;
    isId: boolean;
    isUnique: boolean;
    isUpdatedAt: boolean;
    hasDefaultValue: boolean;
    /** `@map("column")` */
    dbName?: string;
    /** `@db.Xxx` 의 `Xxx` */
    nativeType?: string;
    documentation?: string;
    relation?: PrismaRelationSpec;
}

export interface PrismaModelSpec {
    name: string;
    /** `view` 블록이면 true — 쓰기를 할 수 없다. */
    isView: boolean;
    fields: PrismaFieldSpec[];
    /** `@id` 또는 `@@id([...])`. 없으면 빈 배열. */
    primaryKey: string[];
    /** `@unique` 와 `@@unique([...])` 를 필드 이름 목록으로 */
    uniqueFields: string[][];
    /** `@@map("table")` */
    dbName?: string;
    documentation?: string;
}

export interface PrismaDatasourceSpec {
    provider?: string;
    /** `url = env("NAME")` 의 NAME */
    urlEnvVar?: string;
    /** 주석 처리된 `url = env("NAME")` 의 NAME (예전 동작을 옮길 때만 쓴다) */
    commentedUrlEnvVar?: string;
}

export interface PrismaSchemaSpec {
    models: Map<string, PrismaModelSpec>;
    /** enum 이름 → 스키마에 적힌 값 이름 */
    enums: Map<string, string[]>;
    datasource?: PrismaDatasourceSpec;
}

const PRISMA_SCALARS: ReadonlySet<string> = new Set([
    'String',
    'Boolean',
    'Int',
    'BigInt',
    'Float',
    'Decimal',
    'DateTime',
    'Json',
    'Bytes',
]);

const BLOCK_START = /^(model|view|type|enum|datasource|generator)\s+(\w+)\s*\{$/;
const URL_ENV = /^url\s*=\s*env\(\s*"([^"]+)"\s*\)/;

interface SourceLine {
    /** 문자열 밖의 주석을 뗀 본문 */
    code: string;
    /** 줄 끝 또는 줄 전체 주석의 내용(슬래시 제외) */
    comment: string;
    isDocComment: boolean;
}

/** 큰따옴표 문자열 안을 건너뛰며 `visit` 을 부른다. `visit` 이 true 를 돌려주면 멈춘다. */
function scanOutsideStrings(text: string, visit: (char: string, index: number) => boolean): void {
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i] ?? '';
        if (inString) {
            if (char === '\\') i++;
            else if (char === '"') inString = false;
        } else if (char === '"') {
            inString = true;
        } else if (visit(char, i)) {
            return;
        }
    }
}

function splitComment(rawLine: string): SourceLine {
    let commentStart = -1;
    scanOutsideStrings(rawLine, (char, index) => {
        if (char === '/' && rawLine[index + 1] === '/') {
            commentStart = index;
            return true;
        }
        return false;
    });
    if (commentStart === -1) return { code: rawLine.trim(), comment: '', isDocComment: false };
    const comment = rawLine.slice(commentStart);
    return {
        code: rawLine.slice(0, commentStart).trim(),
        comment: comment.replace(/^\/+/, '').trim(),
        isDocComment: comment.startsWith('///'),
    };
}

/** 문자열 밖의 괄호 깊이 변화량 — 여러 줄에 걸친 속성을 한 줄로 잇는 데 쓴다. */
function bracketDepth(text: string): number {
    let depth = 0;
    scanOutsideStrings(text, (char) => {
        if (char === '(' || char === '[') depth++;
        else if (char === ')' || char === ']') depth--;
        return false;
    });
    return depth;
}

/** `text[open]` 의 여는 괄호와 짝이 맞는 안쪽 내용 */
function insideBrackets(text: string, open: number): string {
    let depth = 0;
    let end = text.length;
    scanOutsideStrings(text.slice(open), (char, index) => {
        if (char === '(' || char === '[') depth++;
        else if (char === ')' || char === ']') {
            depth--;
            if (depth === 0) {
                end = open + index;
                return true;
            }
        }
        return false;
    });
    return text.slice(open + 1, end);
}

/** `@name(args)` 의 args. 괄호 없는 속성은 빈 문자열, 속성이 없으면 undefined. */
function attributeArgs(attributes: string, name: string): string | undefined {
    let result: string | undefined;
    scanOutsideStrings(attributes, (char, index) => {
        if (char !== '@' || !attributes.startsWith(name, index)) return false;
        // `@id` 를 찾을 때 `@@id` 나 `@idx` 에 걸리지 않게 한다.
        const after = attributes[index + name.length] ?? '';
        if (attributes[index - 1] === '@' || /\w/.test(after)) return false;
        result = after === '(' ? insideBrackets(attributes, index + name.length) : '';
        return true;
    });
    return result;
}

function firstString(args: string): string | undefined {
    return args.match(/"((?:[^"\\]|\\.)*)"/)?.[1];
}

/** `[a, b(sort: Desc)]` → `['a', 'b']` */
function fieldList(text: string | undefined): string[] {
    if (!text) return [];
    return text
        .split(',')
        .map((part) => part.trim().match(/^\w+/)?.[0])
        .filter((name): name is string => name !== undefined);
}

/** 첫 번째 `[...]` 의 내용 — `key` 를 주면 `key: [...]` 의 것 */
function bracketList(args: string, key?: string): string[] {
    const from = key === undefined ? 0 : args.search(new RegExp(`\\b${key}\\s*:\\s*\\[`));
    if (from === -1) return [];
    const open = args.indexOf('[', from);
    return open === -1 ? [] : fieldList(insideBrackets(args, open));
}

function parseRelation(args: string): PrismaRelationSpec {
    const relation: PrismaRelationSpec = {
        fields: bracketList(args, 'fields'),
        references: bracketList(args, 'references'),
    };
    const name =
        args.match(/^\s*(?:name\s*:\s*)?"([^"]*)"/) ?? args.match(/\bname\s*:\s*"([^"]*)"/);
    const onDelete = args.match(/\bonDelete\s*:\s*(\w+)/);
    const onUpdate = args.match(/\bonUpdate\s*:\s*(\w+)/);
    if (name?.[1] !== undefined) relation.name = name[1];
    if (onDelete?.[1] !== undefined) relation.onDelete = onDelete[1];
    if (onUpdate?.[1] !== undefined) relation.onUpdate = onUpdate[1];
    return relation;
}

function parseField(
    code: string,
    documentation: string,
    enumNames: ReadonlySet<string>,
): PrismaFieldSpec | undefined {
    const head = code.match(
        /^(\w+)\s+(Unsupported\s*\((?:[^"()]|"(?:[^"\\]|\\.)*")*\)|\w+)(\[\])?(\?)?/,
    );
    const name = head?.[1];
    const rawType = head?.[2];
    if (!head || name === undefined || rawType === undefined) return undefined;

    const attributes = code.slice(head[0].length);
    const isUnsupported = rawType.startsWith('Unsupported');
    const type = isUnsupported ? 'Unsupported' : rawType;
    const kind: PrismaFieldKind = isUnsupported
        ? 'unsupported'
        : PRISMA_SCALARS.has(type)
          ? 'scalar'
          : enumNames.has(type)
            ? 'enum'
            : 'object';

    const field: PrismaFieldSpec = {
        name,
        type,
        kind,
        isList: head[3] !== undefined,
        isRequired: head[4] === undefined,
        isId: attributeArgs(attributes, '@id') !== undefined,
        isUnique: attributeArgs(attributes, '@unique') !== undefined,
        isUpdatedAt: attributeArgs(attributes, '@updatedAt') !== undefined,
        hasDefaultValue: attributeArgs(attributes, '@default') !== undefined,
    };
    const dbName = firstString(attributeArgs(attributes, '@map') ?? '');
    const nativeType = attributes.match(/@db\.(\w+)/)?.[1];
    if (dbName !== undefined) field.dbName = dbName;
    if (nativeType !== undefined) field.nativeType = nativeType;
    if (documentation) field.documentation = documentation;
    if (kind === 'object')
        field.relation = parseRelation(attributeArgs(attributes, '@relation') ?? '');
    return field;
}

interface RawBlock {
    keyword: string;
    name: string;
    documentation: string;
    lines: SourceLine[];
}

/**
 * 블록을 나눈다. Prisma 는 닫는 중괄호를 한 줄에 단독으로 쓰므로 `}` 만 있는 줄에서 끝낸다
 * (`@default("{}")` 의 중괄호에서 끊기지 않는다). 닫히지 않은 블록은 버린다.
 */
function splitBlocks(content: string): RawBlock[] {
    const blocks: RawBlock[] = [];
    let current: RawBlock | undefined;
    let documentation: string[] = [];
    for (const rawLine of content.split(/\r?\n/)) {
        const line = splitComment(rawLine);
        if (!current) {
            const start = line.code.match(BLOCK_START);
            if (start?.[1] !== undefined && start[2] !== undefined) {
                current = {
                    keyword: start[1],
                    name: start[2],
                    documentation: documentation.join('\n'),
                    lines: [],
                };
                documentation = [];
            } else if (line.isDocComment) {
                documentation.push(line.comment);
            } else if (line.code) {
                documentation = [];
            }
        } else if (line.code === '}') {
            blocks.push(current);
            current = undefined;
        } else {
            current.lines.push(line);
        }
    }
    return blocks;
}

/** 괄호가 열린 채 끝난 줄을 다음 줄과 이어 붙인다. */
function joinContinuations(lines: SourceLine[]): SourceLine[] {
    const joined: SourceLine[] = [];
    let pending: SourceLine | undefined;
    for (const line of lines) {
        const merged: SourceLine = pending
            ? { ...pending, code: `${pending.code} ${line.code}`.trim() }
            : line;
        if (merged.code && bracketDepth(merged.code) > 0) {
            pending = merged;
        } else {
            joined.push(merged);
            pending = undefined;
        }
    }
    if (pending) joined.push(pending);
    return joined;
}

function parseModel(block: RawBlock, enumNames: ReadonlySet<string>): PrismaModelSpec {
    const model: PrismaModelSpec = {
        name: block.name,
        isView: block.keyword === 'view',
        fields: [],
        primaryKey: [],
        uniqueFields: [],
    };
    if (block.documentation) model.documentation = block.documentation;

    let documentation: string[] = [];
    for (const line of joinContinuations(block.lines)) {
        if (!line.code) {
            if (line.isDocComment) documentation.push(line.comment);
            continue;
        }
        if (line.code.startsWith('@@')) {
            const args = line.code.includes('(')
                ? insideBrackets(line.code, line.code.indexOf('('))
                : '';
            const key = line.code.match(/^@@(\w+)/)?.[1];
            if (key === 'id') model.primaryKey = bracketList(args);
            else if (key === 'unique') model.uniqueFields.push(bracketList(args));
            else if (key === 'map') {
                const dbName = firstString(args);
                if (dbName !== undefined) model.dbName = dbName;
            }
        } else {
            if (line.isDocComment) documentation.push(line.comment);
            const field = parseField(line.code, documentation.join('\n'), enumNames);
            if (field) {
                model.fields.push(field);
                if (field.isId) model.primaryKey = [field.name];
                if (field.isUnique) model.uniqueFields.push([field.name]);
            }
        }
        documentation = [];
    }
    return model;
}

function parseDatasource(block: RawBlock): PrismaDatasourceSpec {
    const datasource: PrismaDatasourceSpec = {};
    for (const line of block.lines) {
        const provider = line.code.match(/^provider\s*=\s*"([^"]+)"/)?.[1];
        const url = line.code.match(URL_ENV)?.[1];
        const commentedUrl = line.code ? undefined : line.comment.match(URL_ENV)?.[1];
        if (provider !== undefined) datasource.provider = provider;
        if (url !== undefined) datasource.urlEnvVar = url;
        if (commentedUrl !== undefined) datasource.commentedUrlEnvVar = commentedUrl;
    }
    return datasource;
}

/** 스키마 텍스트를 해석한다. 던지지 않는다. */
export function parsePrismaSchema(content: string): PrismaSchemaSpec {
    const blocks = splitBlocks(content);
    const enums = new Map<string, string[]>();
    for (const block of blocks) {
        if (block.keyword !== 'enum') continue;
        const values = block.lines
            .map((line) => line.code.match(/^\w+/)?.[0])
            .filter((value): value is string => value !== undefined);
        enums.set(block.name, values);
    }

    const enumNames = new Set(enums.keys());
    const schema: PrismaSchemaSpec = { models: new Map(), enums };
    for (const block of blocks) {
        if (block.keyword === 'model' || block.keyword === 'view') {
            schema.models.set(block.name, parseModel(block, enumNames));
        } else if (block.keyword === 'datasource' && !schema.datasource) {
            schema.datasource = parseDatasource(block);
        }
    }
    return schema;
}

/**
 * 모델을 이름으로 찾는다. 스키마의 이름(`PostTag`)과 Prisma 클라이언트 속성 이름(`postTag`)을
 * 모두 받는다 — `router.CRUD('db', 'postTag')` 처럼 문서가 소문자 이름을 쓰기 때문이다.
 */
export function findPrismaModel(
    schema: PrismaSchemaSpec,
    modelName: string,
): PrismaModelSpec | undefined {
    const exact = schema.models.get(modelName);
    if (exact) return exact;
    for (const model of schema.models.values()) {
        if (model.name.charAt(0).toLowerCase() + model.name.slice(1) === modelName) return model;
    }
    return undefined;
}
