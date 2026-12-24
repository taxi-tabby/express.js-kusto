/**
 * Primary key / ID 파서 헬퍼 모음
 *
 * ExpressRouter 의 CRUD 라우터에서 사용하는 순수(pure) ID 파싱 함수들을 모아둔 모듈.
 * 인스턴스 상태에 의존하지 않으며, 실패는 던진 오류로 알린다(CRUD 는 400 으로 답한다).
 */

/**
 * UUID 검증 정규식 (단일 출처 / SSOT).
 * lenient 규칙: 8-4-4-4-12 hex (RFC 버전/variant 비강제). 필터 값과 기본 키 검증이 이 규칙을 공유한다.
 */
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 주어진 문자열이 UUID(lenient) 형식인지 검사 */
export const isUuid = (value: string): boolean => UUID_REGEX.test(value);

/**
 * UUID 전용 파서 (검증 포함)
 */
export const parseUuid = (uuid: string): string => {
    if (!UUID_REGEX.test(uuid)) {
        throw new Error(`Invalid UUID format: ${uuid}`);
    }
    return uuid;
};

/**
 * 문자열 그대로 반환하는 파서
 */
export const parseString = (value: string): string => {
    return value;
};

/**
 * 정수 전용 파서 (검증 포함)
 */
export const parseInt_ = (value: string): number => {
    // parseInt 는 '12abc' 를 12 로 읽어 다른 행을 가리키게 한다 — 전체가 정수일 때만 받는다.
    const parsed = /^[+-]?\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(parsed)) {
        throw new Error(`Invalid integer format: ${value}`);
    }
    return parsed;
};

/** BigInt 기본 키 파서 (검증 포함). 컬럼이 담지 못하는 64비트 밖의 값은 드라이버에서야 실패한다. */
export const parseBigInt = (value: string): bigint => {
    const parsed = /^[+-]?\d+$/.test(value) ? BigInt(value) : undefined;
    if (parsed === undefined || BigInt.asIntN(64, parsed) !== parsed) {
        throw new Error(`Invalid integer format: ${value}`);
    }
    return parsed;
};

/**
 * 스마트 ID 파서 - 입력값을 보고 적절한 타입으로 변환
 * UUID 형식이 아닌 경우 숫자를 문자열로 안전하게 처리
 */
export const parseIdSmart = (id: string): any => {
    // 먼저 입력값 검증
    if (!id || typeof id !== 'string') {
        throw new Error('Invalid ID format: ID must be a non-empty string');
    }

    // UUID 패턴 체크 (lenient, UUID_REGEX 단일 출처)
    if (UUID_REGEX.test(id)) {
        return id; // 유효한 UUID 그대로 반환
    }

    // 순수 숫자인 경우 숫자로 변환
    if (/^\d+$/.test(id)) {
        const numValue = parseInt(id, 10);
        if (!isNaN(numValue) && numValue > 0) {
            return numValue;
        }
    }

    // 유효한 문자열 ID인 경우 (알파넷, 숫자, 하이픈, 언더스코어 허용)
    if (/^[a-zA-Z0-9_-]+$/.test(id)) {
        return id;
    }

    // 나머지 경우 에러 발생
    throw new Error(`Invalid ID format: '${id}' is not a valid UUID, number, or string identifier`);
};

/** 기본 키 필드에 대해 스키마에서 읽은 사실 */
export interface PrimaryKeyFieldInfo {
    type: string;
    nativeType?: string;
}

/**
 * 기본 키의 스키마 타입에 맞는 파서를 고른다.
 * 스키마를 읽지 못했을 때만 필드 이름과 값의 모양으로 추정한다 — 추정은 String 키 '123' 을
 * 숫자로 바꿔 조회를 깨뜨리므로 타입을 알면 쓰지 않는다.
 */
export const getSmartPrimaryKeyParser = (
    primaryKey: string,
    field?: PrimaryKeyFieldInfo,
): ((value: string) => any) => {
    if (field) {
        if (field.nativeType === 'Uuid') return parseUuid;
        if (field.type === 'Int') return parseInt_;
        if (field.type === 'BigInt') return parseBigInt;
        if (field.type === 'String') return parseString;
    }
    return primaryKey.includes('uuid') ? parseUuid : parseIdSmart;
};
