import type { ResponseSerializer } from '@lib/http/serialization/serializer';

/**
 * CRUD 엔진 기본값/액션 어휘 단일 출처 (SSOT).
 *
 * 과거 'id'(기본키) / 'deletedAt'(소프트삭제 필드) / 10(기본 페이지 크기) 기본값과
 * CRUD 액션 목록이 crudRouteBuilder / crudHelpers / crudSchemaTypes / crudSchemaRegistry 에
 * 흩어져 하드코딩돼 있었다. 프레임워크 기본값을 한 곳에서 바꿀 수 있도록 모은다.
 */

/** CRUD :id 파라미터의 기본 기본키 이름 */
export const DEFAULT_PRIMARY_KEY = 'id';

/** 소프트 삭제 타임스탬프 컬럼의 기본 필드명 */
export const DEFAULT_SOFT_DELETE_FIELD = 'deletedAt';

/** index 페이지네이션 기본 페이지 크기 */
export const DEFAULT_PAGE_SIZE = 10;

/** `maxPageSize` 미지정 시 page[size] / page[limit] 의 상한 */
export const DEFAULT_MAX_PAGE_SIZE = 1000;

/** `maxAtomicOperations` 미지정 시 `/atomic` 한 요청의 작업 수 상한 */
export const DEFAULT_MAX_ATOMIC_OPERATIONS = 100;

/** 기본 CRUD 액션 (recover 제외) */
export const CRUD_ACTIONS = ['index', 'show', 'create', 'update', 'destroy'] as const;

/** recover 포함 전체 CRUD 액션 (soft-delete 활성 시 라우트 생성 대상) */
export const CRUD_ACTIONS_WITH_RECOVER = [...CRUD_ACTIONS, 'recover'] as const;

export type CrudAction = (typeof CRUD_ACTIONS_WITH_RECOVER)[number];

/** 이름 목록 대신 적으면 모두 연다. */
export const ALLOW_ALL = 'all';

/** 클라이언트에게 여는 이름들. 적은 것만 열고, 전부 열려면 `'all'` 이라고 적는다. */
export type AllowList = readonly string[] | typeof ALLOW_ALL;

/** 클라이언트가 보낸 속성을 저장하는 액션. 켜려면 `allowedAttributes` 를 적어야 한다. */
export const ATTRIBUTE_ACTIONS = ['create', 'update'] as const;

type AttributeAction = (typeof ATTRIBUTE_ACTIONS)[number];

/** 응답에 행을 싣는 액션. 켜려면 `serialize` 를 적어야 한다. */
export const ROW_ACTIONS = ['index', 'show', 'create', 'update', 'recover'] as const;

type RowAction = (typeof ROW_ACTIONS)[number];

/** 응답에 내보낼 필드. 전부 내보내려면 `'all'` 이라고 적는다. */
export type FieldChoice<T = any> = ResponseSerializer<T> | typeof ALLOW_ALL;

/** 내보낼 필드를 실제로 정한 값인가. `{}` 나 오타는 아무것도 감추지 않으므로 정한 것이 아니다. */
export function isFieldChoice(value: unknown): value is FieldChoice {
    if (value === ALLOW_ALL || typeof value === 'function') return true;
    const { pick, omit } = (value ?? {}) as { pick?: unknown; omit?: unknown };
    return Array.isArray(pick) || Array.isArray(omit);
}

/**
 * 여는 액션, 받을 속성, 내보낼 필드.
 * `only`/`except` 중 하나는 반드시 적는다 — 적지 않은 `CRUD()` 가 삭제까지 열지 않게.
 * 생성·수정을 열면 `allowedAttributes` 도 적는다 — `role` 같은 필드를 클라이언트가 정하지 않게.
 * 행을 돌려주는 액션을 열면 `serialize` 도 적는다 — `passwordHash` 같은 필드가 말없이 나가지 않게.
 * `except` 로 연 쓰기의 `allowedAttributes` 누락은 타입으로 알 수 없어 부팅할 때 막는다.
 */
export type CrudActionChoice<TSerialize = FieldChoice> =
    | {
          only: readonly Exclude<CrudAction, RowAction>[];
          except?: readonly CrudAction[];
          allowedAttributes?: AllowList;
          serialize?: TSerialize;
      }
    | {
          only: readonly Exclude<CrudAction, AttributeAction>[];
          except?: readonly CrudAction[];
          allowedAttributes?: AllowList;
          serialize: TSerialize;
      }
    | {
          only: readonly CrudAction[];
          except?: readonly CrudAction[];
          allowedAttributes: AllowList;
          serialize: TSerialize;
      }
    | {
          only?: undefined;
          except: readonly CrudAction[];
          allowedAttributes?: AllowList;
          serialize: TSerialize;
      };
