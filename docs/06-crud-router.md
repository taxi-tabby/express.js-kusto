# CRUD 라우터 가이드

`router.CRUD(db, model, options)` 한 줄로 JSON:API v1.1 REST 엔드포인트를 만드는 방법입니다. 0.6 이하에서 올리는 경우 [0.7.0 마이그레이션](./23-migration-0.7.0.md)을, 0.3 이하라면 [0.4.0 마이그레이션](./18-migration-0.4.0.md)도 먼저 보세요.

## 1. 기본 사용법

```typescript
// src/app/routes/posts/route.ts
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();
router.CRUD('default', 'post', {
    only: ['index', 'show'],
    serialize: { pick: ['title', 'content'] }, // 응답에 나갈 필드. id 는 언제나 나간다
});
export default router.build();
```

**여는 액션은 반드시 적습니다.** `only` 도 `except` 도 없으면 타입 검사와 부팅이 실패합니다. 한 줄로 인증 없는 삭제까지 열리지 않게 하기 위해서입니다. 읽기도 인증 없이 열리므로, 공개해도 되는 데이터가 아니거나 쓰기를 열 때는 [인증 가이드](./15-authentication.md)의 CRUD 보호를 함께 보세요.

**적지 않은 것은 열리지 않습니다.** 나중에 스키마에 `passwordHash` 를 더해도 `pick` 에 없으면 나가지 않습니다.

| 열 것 | 적지 않으면 | 옵션 |
|---|---|---|
| 액션 | 부팅 실패 | `only` / `except` |
| 응답에 내보낼 필드 | 부팅 실패 | `serialize` |
| 생성·수정으로 받을 속성과 관계 | 부팅 실패 | `allowedAttributes` |
| 다른 모델의 행 보기 | 관계가 없는 것처럼 동작 | `allowedIncludes` |
| 연 관계에서 내보낼 필드 | 부팅 실패 | `serializeIncludes` |
| 삭제된 행 보기 | 403 | `softDelete.allowIncludeDeleted` |

이 문서의 나머지 예제는 설명하는 옵션만 보이려고 액션과 `serialize` 를 생략합니다.

### 만들어지는 엔드포인트

| 메서드 | 경로 | 필요한 액션 | 설명 |
|--------|------|------|------|
| `GET` | `/` | `index` | 목록. 페이지 지정이 **필수**(없으면 400 `PAGINATION_REQUIRED`) |
| `GET` | `/:id` | `show` | 한 건 |
| `POST` | `/` | `create` | 생성 (201) |
| `PUT` / `PATCH` | `/:id` | `update` | 수정 (둘 다 보낸 속성만 바꾼다) |
| `DELETE` | `/:id` | `destroy` | 삭제 (204, soft delete 면 200) |
| `POST` | `/:id/recover` | `recover` + `softDelete` | 복구 |
| `POST` | `/atomic` | `create`·`update`·`destroy` 중 하나 | 여러 쓰기를 한 트랜잭션으로 |
| `GET` | `/:id/:relation` | `show` | 관계로 이어진 리소스 (`allowedIncludes` 에 있는 관계만) |
| `GET` | `/:id/relationships/:relation` | `show` | 관계 식별자 (`allowedIncludes` 에 있는 관계만) |
| `POST` / `PATCH` / `DELETE` | `/:id/relationships/:relation` | `update` | 관계 추가 / 교체 / 제거 (204) |

`only: ['index', 'show']` 인 라우터에는 쓰기 경로가 하나도 생기지 않습니다. 관계 라우트와 `/atomic` 은 별도 권한이 아니라 표의 액션을 부르는 다른 입구이며, 그 액션의 미들웨어·검증·훅·`scope` 를 똑같이 거칩니다.

## 2. 접근 제어

### 액션 고르기

```typescript
router.CRUD('default', 'post', { only: ['index', 'show'] });
router.CRUD('default', 'post', { except: ['destroy'], atomic: false });
```

둘 다 적으면 `only` 가 이기고 경고가 남습니다.

### 미들웨어

```typescript
router.CRUD('default', 'post', {
    middleware: {
        create: [authMiddleware],
        update: [authMiddleware, ownershipMiddleware],
    },
});
```

`/atomic` 에서는 작업마다 그 액션의 미들웨어가 돕니다. 이때 `req.params`·`req.body`·`req.method` 는 그 작업이 개별 요청이었을 때의 값입니다. 모든 라우트에 하나를 걸려면 `CRUD()` 앞에 `WITH('auth')` 를 둡니다.

### 행 범위 (`scope`)

```typescript
router.CRUD('default', 'post', {
    scope: (req) => ({ tenantId: req.user.tenantId }),
    hooks: {
        beforeCreate: (data, req) => ({ ...data, tenantId: req.user.tenantId }),
    },
});
```

조회·수정·삭제·복구·관계·atomic 모두에 `AND` 로 붙고, 범위 밖의 행은 404 입니다. 조건에 `undefined` 가 있으면 전체를 내주는 대신 500 으로 실패합니다. 관계를 돌아 같은 모델로 오는 행(`?include=author.posts`)도 걸러집니다. `scope` 는 이 모델의 행만 제한합니다. **새 행의 값은 `beforeCreate` 에서 정하고**(훅이 `data` 를 덮어써 클라이언트가 보낸 `tenantId` 를 무시합니다), 관계로 불러오거나 잇는 **다른 모델**의 행은 `allowedIncludes`·`allowedAttributes` 와 훅으로 제한하세요. `beforeIndex`/`beforeShow` 의 조건은 조회에만 적용되므로 권한 조건은 `scope` 에 적습니다.

저장한 결과도 범위 안에 있어야 합니다. `{ "tenantId": "다른 테넌트" }` 처럼 행을 범위 밖에 두는 생성·수정은 **403** 이고 저장되지 않습니다. 훅이 정한 값도 같으므로, 행을 범위 밖으로 옮기는 기능은 별도 라우트로 만드세요. 같은 모델을 가리키는 관계(부모·답글 등)로 범위 밖의 행을 잇거나 빼면 **422** 입니다(외래 키 속성 포함). 없는 행을 보내도 같은 응답이라 범위 밖 행의 존재가 드러나지 않습니다. 다만 클라이언트가 id 를 정할 수 있으면 생성할 때의 중복 오류(409)로 드러나므로, 이것도 감추려면 `allowedAttributes` 에서 기본 키를 빼세요. 이메일처럼 값이 겹칠 수 없는 다른 필드도 409 로 드러납니다. `/atomic` 도 없는 행과 범위 밖의 행에는 똑같이 before 훅을 부르지 않습니다. 같은 요청의 앞선 작업이 만드는 행에는 부릅니다. 다른 모델의 행(글의 댓글 등)도 지금 범위 밖의 행에 속해 있으면 가져올 수 없고 422 입니다. 목록을 통째로 바꿔도 범위 밖의 행은 이어진 채로 남습니다. 1:1 관계에서 범위 밖의 행이 외래 키로 이 행을 가리키고 있으면, 비워도 그 연결은 남고 다른 행으로 바꾸려 하면 422 입니다. 바꾸는 관계 자체를 `scope` 조건으로 쓰는 것(`{ replies: { some: ... } }`)은 피하세요. 모델에 Json·목록 열이나 밀리초보다 정밀한 시각이 있으면 그 관계를 바꾸는 요청이 404 로 거부될 수 있습니다.

### 받을 속성 (`allowedAttributes`)

```typescript
router.CRUD('default', 'user', { allowedAttributes: ['name', 'email', 'posts'] });
```

목록에 없는 속성과 관계는 400 입니다. `create` 나 `update` 를 열면 **반드시 적어야** 하고, 없으면 부팅이 실패합니다. `role` 처럼 클라이언트가 정하면 안 되는 필드가 모르는 사이에 열리지 않게 하기 위해서입니다. 관리자용처럼 정말 전부 받을 때만 `allowedAttributes: 'all'` 로 적으세요. 이때는 나중에 스키마에 더한 필드도 바로 열립니다. `'all'` 이어도 다음은 언제나 거부됩니다: `attributes` 안의 관계 이름, 스칼라 필드의 객체·배열 값(Prisma 중첩 쓰기), 수정 시 기본 키 변경, soft delete 필드 직접 설정. 훅이 만든 값은 검사하지 않습니다.

### 응답에 내보낼 필드 (`serialize`, `serializeIncludes`)

```typescript
router.CRUD('default', 'post', {
    serialize: { pick: ['title', 'content', 'author'] },
    serializeIncludes: { author: { pick: ['name'] } },
});
```

행을 돌려주는 액션(`index`, `show`, `create`, `update`, `recover`)을 열면 `serialize` 를 **반드시 적어야** 하고, 없으면 부팅이 실패합니다. `only: ['destroy']` 는 행을 돌려주지 않으므로 적지 않아도 됩니다.

| 값 | 내보내는 것 | 나중에 스키마에 더한 필드 |
|---|---|---|
| `{ pick: [...] }` | 적은 것만 | 나가지 않음 |
| `{ omit: [...] }` | 적은 것을 뺀 나머지 | **나감** |
| `(row, req) => ...` | 함수가 돌려준 것 | 함수에 달림 |
| `'all'` | 전부 | **나감** |

- 관계를 열었다면 관계 이름도 `pick` 에 적어야 나옵니다. 빠뜨리면 부팅할 때 경고합니다.
- 연 관계도 **모델마다** 내보낼 필드를 골라야 부팅됩니다. `comments.author` 를 열면 그 앞부분인 `comments` 도 열리므로 둘 다 고릅니다. 같은 모델을 다른 경로에서 이미 골랐거나 루트 모델로 돌아오는 경로는 다시 적지 않아도 됩니다.
- 관계의 필드를 전부 내보내려면 `{ author: 'all' }`, 모든 관계에 그렇게 하려면 `serializeIncludes: 'all'` 입니다. `{ author: 'all' }` 은 같은 모델의 다른 항목이 감춘 필드를 되살리지 않습니다.
- `serializeIncludes` 의 키는 `?include=` 경로입니다. 같은 모델에 다른 경로(`comments.author`)로 닿아도 적용되고, 관계를 돌아 루트 모델로 오면 `serialize` 가 적용됩니다. 여러 항목이 겹치면 모두 적용됩니다. 다만 정확한 경로의 항목이 `pick` 이면 그것만 씁니다.
- 감춘 필드는 필터와 정렬에도 쓸 수 없습니다. 결과 개수나 순서로 값을 알아낼 수 있기 때문입니다. 없는 필드와 같은 문장으로 거부합니다.
- serializer 가 **함수**면 무엇을 감추는지 알 수 없으므로 `allowedFilters`/`allowedSorts` 를 적어야 필터·정렬을 쓸 수 있습니다.
- 응답의 `id` 가 되는 필드(`primaryKey`)는 언제나 남습니다. `primaryKey` 를 다른 필드로 바꿨다면 스키마의 기본 키는 다른 필드처럼 감출 수 있습니다.

### 필터·정렬 목록 (`allowedFilters`, `allowedSorts`)

```typescript
router.CRUD('default', 'post', {
    allowedFilters: ['title', 'author.name'],
    allowedSorts: ['createdAt'],
});
```

적으면 그 목록만으로 판단합니다(빈 배열 = 금지). 적지 않으면 응답에 보이는 필드와, `allowedIncludes` 로 연 관계의 보이는 필드를 허용합니다.

### include 정책

```typescript
router.CRUD('default', 'post', {
    maxIncludeCount: 5,
    maxIncludeDepth: 3,
    allowedIncludes: ['author', 'comments.author'],  // 정확 일치 또는 그 앞부분
    defaultIncludes: ['author'],                     // 언제나 함께 로드, 정책 검증을 거치지 않음
});
```

**`allowedIncludes` 를 적지 않으면 관계를 볼 수 없습니다**(`defaultIncludes` 에 적은 것은 이미 응답에 실리므로 열려 있습니다). 관계를 열면 `serializeIncludes: { author: { pick: ['name'] } }` 처럼 그 모델에서 내보낼 필드도 적습니다. 모든 관계를 깊이 제한 없이 열려면 `allowedIncludes: 'all'` 입니다. 이때는 스키마에서 관계로 이어지는 모델마다(`pick` 으로 감추거나 `maxIncludeDepth` 보다 깊은 것도) 필드를 고르거나 `serializeIncludes: 'all'` 로 적습니다. 일부만 필요하면 이름을 적는 쪽이 짧습니다.

위반은 400 `INCLUDE_LIMIT_EXCEEDED` / `INCLUDE_DEPTH_EXCEEDED` / `INCLUDE_NOT_ALLOWED` 입니다. 이 정책은 `select`, 관계 필터·정렬에도 적용되고, 관계 조회 라우트는 열지 않은 관계에 404 로 답합니다.

## 3. 동작 옵션

### 기본 키

```typescript
router.CRUD('default', 'user', { primaryKey: 'uuid' });
router.CRUD('default', 'order', {
    primaryKey: 'orderCode',
    primaryKeyParser: (value) => {
        if (!/^[A-Z]{3}-\d{6}$/.test(value)) throw new Error('bad code');
        return value;
    },
});
```

파서를 적지 않으면 `schema.prisma` 의 필드 타입(`String`/`Int`/`BigInt`/`@db.Uuid`)으로 읽습니다. 형식이 틀리면(`12abc` 등) 400 입니다. `ExpressRouter.parseUuid`/`parseInt`/`parseString` 을 직접 지정할 수도 있습니다.

`primaryKey` 는 이 모델의 행이 나오는 모든 곳에 쓰입니다. 관계나 `included` 로 닿은 같은 모델의 행도 이 필드가 `id` 이고, 관계를 바꿀 때도 이 값을 보냅니다. 비어 있을 수 없는 고유 필드를 쓰세요. 값이 빈 행은 스키마의 기본 키가 `id` 로 나오지만 그 주소로는 열리지 않고, 관계에 그 `id` 를 보내면 404(`scope` 가 있으면 422)입니다.

### 그 밖의 옵션

| 옵션 | 기본값 | 설명 |
|------|--------|------|
| `resourceType` | 모델 이름의 소문자 | 응답의 `data.type`. 관계 리소스는 대상 모델 이름의 소문자 |
| `includeMerge` | `false` | `true` 면 `included` 대신 `attributes` 안에 관계를 넣는다 |
| `maxPageSize` | `1000` | `page[size]`·`page[limit]` 상한. 넘으면 400 |
| `atomic` | `true` | `POST /atomic` 을 만들지 여부 |
| `maxAtomicOperations` | `100` | 한 요청의 작업 수 상한 |

### Soft Delete

```typescript
router.CRUD('default', 'user', {
    softDelete: {
        enabled: true,
        field: 'deletedAt',
        allowIncludeDeleted: (req) => req.user?.role === 'admin',
    },
});
```

- `DELETE` 는 `field` 에 현재 시각을 적고, `/recover` 는 `null` 로 되돌립니다. `/atomic` 의 remove 도 같습니다.
- 삭제된 행의 조회·수정·재삭제는 410 `RESOURCE_DELETED`, 삭제되지 않은 행의 복구는 409 입니다.
- `?include_deleted=true` 는 `allowIncludeDeleted` 를 `true` 나 함수로 적은 경우에만 쓸 수 있습니다. 허용되지 않으면 403 입니다.
- 목록 관계를 통째로 교체하면(PATCH), 자식 모델에도 같은 필드가 있고 외래 키가 자식 쪽에 있을 때 빠진 자식은 soft delete 되고 다시 들어온 자식은 복구됩니다.
- 같은 필드를 가진 모델이면 **목록 관계**(`include`, 관계 라우트, 관계 필터)에서도 삭제된 행이 빠집니다. 단일 관계(글의 작성자)는 삭제된 행이어도 보입니다. 가리키는 쪽이 아직 살아 있기 때문입니다.

### 검증 (`validation`)

```typescript
router.CRUD('default', 'user', {
    validation: {
        create: {
            body: {
                name: { required: true, type: 'string' },
                email: { required: true, type: 'email' },
            },
        },
    },
});
```

`body` 스키마는 `data.attributes` 를 검사합니다. 스키마에 최상위 `data` 키가 있으면 문서 전체를, `recover` 는 본문 전체를 검사합니다. 실패는 필드마다 `source.pointer` 가 붙은 422 이고, 통과한 값은 `req.validatedData` 에 있습니다(저장되는 값은 요청 원본이므로 가공은 `beforeCreate`/`beforeUpdate` 에서 합니다). **스키마에 없는 속성은 검사 없이 저장됩니다.** 받을 속성은 `allowedAttributes` 가 정합니다.

### 훅

| 훅 | 받는 값 | 돌려주면 |
|----|---------|----------|
| `beforeIndex` / `beforeShow` | Prisma 조회 옵션 | 그 옵션으로 조회 |
| `beforeCreate` / `beforeUpdate` | 저장할 data | 그 값으로 저장 |
| `afterCreate` / `afterUpdate` / `afterRecover` | 저장된 행 | 그 값으로 응답 |
| `beforeDestroy` / `afterDestroy` / `beforeRecover` | id | (무시) |

`beforeIndex`/`beforeShow` 에서 `allowedIncludes` 에 없는 관계를 `include` 로 더하면 부팅 검사가 알 수 없습니다. `includeMerge` 를 쓴다면 그 관계의 필드가 모두 나갈 수 있으니 `serializeIncludes` 에도 적으세요.

아무것도 돌려주지 않으면 원래 값(훅이 직접 고쳤다면 고친 값)을 씁니다. `before` 훅에서 `HttpRejection` 을 던지면 그 상태와 코드로 답하고 저장하지 않습니다. `/atomic` 에서는 모든 `before` 훅이 저장 전에, `after` 훅은 커밋된 뒤에 돕니다. 범위 밖이거나 이미 삭제된 행에 대해서는 `before` 훅을 부르지 않습니다.

**`after` 훅은 저장이 끝난 뒤에 돌므로 실패해도 요청은 성공입니다.** 되돌릴 수 없는 저장을 실패로 답하면 클라이언트가 다시 보내 두 번 저장하기 때문입니다. `HttpRejection` 을 던져도 같습니다.

- 응답에 `meta.afterCommitFailed: true` 가 붙습니다. 상태 코드는 평소와 같습니다(201·200). 평소 본문 없이 204 로 답하는 완전 삭제와 관계 변경만 이때 `meta` 를 담은 200 으로 답합니다.
- 훅이 감추려던 필드가 나가지 않게, `data` 가 있으면 `type`·`id`·`links` 만 담습니다.
- 서버에는 `CRUD after hook failed` 오류 로그가 남습니다.
- 저장한 뒤 `serialize` 함수가 던지거나, 훅이 `id` 없는 값을 돌려줘 응답을 만들지 못할 때도 같습니다(로그는 `CRUD response failed`).
- `/atomic` 에서는 그 작업의 결과에만 표시되고 나머지 `after` 훅은 계속 돕니다.

막아야 하는 검사는 `before` 훅에 두고, 메일처럼 반드시 처리돼야 하는 일은 `after` 훅에서 바로 하지 말고 재시도할 수 있는 작업으로 남기세요.

### Atomic Operations

```json
{
  "atomic:operations": [
    { "op": "add", "data": { "type": "post", "attributes": { "title": "A" } } },
    { "op": "update", "data": { "type": "post", "id": "p1", "attributes": { "title": "B" } } },
    { "op": "remove", "ref": { "type": "post", "id": "p2" } },
    { "op": "update", "ref": { "type": "post", "id": "p1", "relationship": "author" }, "data": { "type": "user", "id": "u1" } }
  ]
}
```

모두 저장되거나 하나도 저장되지 않습니다. 오류의 `source.pointer` 는 `/atomic:operations/<번호>` 로 시작합니다. 이 라우터의 모델만 다루며 `href` 와 `lid` 는 지원하지 않습니다(400).

### 폼 본문과 쿠키 인증

본문을 받는 쓰기(생성·수정·관계 변경·atomic)는 폼과 `text/*` 본문을 415 로 거부합니다. 다른 사이트의 폼이 사용자의 쿠키로 저장하는 것을 막기 위해서입니다. 본문이 필요 없는 `POST /:id/recover` 는 이 방법으로 막을 수 없으니, 쿠키로 인증한다면 `SameSite` 쿠키나 CSRF 토큰을 따로 두세요.

## 4. 쿼리

### 페이지

```bash
GET /posts?page[number]=2&page[size]=10
GET /posts?page[offset]=20&page[limit]=10
GET /posts?page[cursor]=<nextCursor>&page[size]=10
```

`metadata.pagination.nextCursor` 는 다음 요청의 `page[cursor]` 에 그대로 씁니다. 더 없으면 `nextCursor` 와 `links.next` 가 없습니다. `links` 는 현재 필터·정렬을 유지합니다. 정렬을 적지 않으면 기본 키 순서이고, 정렬 값이 같은 행의 순서도 기본 키로 고정됩니다. 세 방식은 섞을 수 없고(400), 목록에서 볼 수 없는 행은 커서가 될 수 없습니다(400). `primaryKey` 필드가 빈 행도 커서가 될 수 없으므로, 그런 행이 있으면 `page[number]` 나 `page[offset]` 을 쓰세요.

비어 있을 수 있는 관계를 지나는 정렬(`sort=parent.name` 에서 `parent` 가 `Parent?`)에는 커서를 쓸 수 없습니다. `page[cursor]` 는 400 `INVALID_SORT` 이고 `nextCursor` 도 나오지 않습니다. `page[number]` 나 `page[offset]` 을 쓰세요.

### include · select · fields

```bash
GET /posts?include=author,comments.author&page[number]=1&page[size]=10
GET /posts/p1?select=title,author.name
GET /posts/p1?include=author&fields[post]=title&fields[user]=name
```

`select` 는 DB 에서 읽을 필드를, `fields[type]` 은 응답에 실을 필드를 고릅니다. create/update 응답에도 `include` 와 `fields` 를 쓸 수 있습니다.

### 정렬

```bash
GET /posts?sort=-createdAt,author.name&page[number]=1&page[size]=10
```

목록 관계를 지나는 정렬과 목록·Json 필드 정렬은 400 입니다.

### 필터

```bash
filter[title_contains]=React                 # 연산자
filter[createdAt_between]=2024-01-01,2024-02-01
filter[author.name_eq]=Kim                   # 단일 관계
filter[tags.name_in]=js,ts                   # 목록 관계: 하나라도 맞으면(some)
filter[or][0][title_eq]=A&filter[or][1][title_eq]=B
```

여러 조건은 모두 만족해야 하고, 같은 목록 관계에 건 조건들은 한 자식이 모두 만족해야 합니다. 값은 `schema.prisma` 의 필드 타입으로 변환하며 맞지 않으면 400 `INVALID_FILTER` 입니다.

| 연산자 | 뜻 |
|--------|----|
| `eq`(생략 가능), `ne` | 같음, 다름 |
| `gt` `gte` `lt` `lte` `between` | 비교, 범위(값 2개) |
| `in` `not_in` | 쉼표 목록 |
| `contains` `start` `end` | 부분 일치, 앞, 뒤 |
| `like` `ilike` | 글자 그대로의 부분 일치(`ilike` 는 대소문자 무시, PostgreSQL). `%` 는 `\%` 로 적는다 |
| `null` `not_null` `present` `exists` `blank` | null 검사만 한다. 빈 문자열은 null 이 아니다. 값은 `true`/`false` |
| `all` `elemMatch` `size` | 스칼라 목록·Json 배열. `size` 는 0 만 |

`regex` 와 0 이 아닌 `size` 는 Prisma 에 대응 기능이 없어 400 입니다. Json 필드의 null 검사도 지원하지 않습니다.

## 5. 응답

- `relationships` 에는 로드된 관계만 실립니다. 빈 목록은 `data: []`, 없는 단일 관계는 `data: null` 입니다.
- 복합 키 모델이 `included` 에 실리면 `id` 는 키 값을 `:` 로 이은 문자열입니다. 복합 키 대상은 id 로 연결할 수 없습니다(422). 이 라우터의 모델이고 `primaryKey` 로 필드 하나를 정했다면 두 경우 모두 그 필드를 씁니다.
- `included` 의 `links.self` 는 이 라우터의 모델에만 붙습니다.
- 관계를 비우면 그 관계만 쓰는 외래 키 열을 비우고, 다른 관계와 나눠 쓰는 열은 둡니다. 열을 나눠 쓰는 두 관계가 서로 다른 값을 정하거나, 이을 행의 참조되는 열이 비어 있으면 422 입니다. 외래 키가 곧 `primaryKey` 인 관계도 다른 행으로 바꿀 수 없습니다(422).

## 6. 스키마를 읽지 못할 때

필드 규칙은 실행 시 `src/app/db/<name>/schema.prisma` 를 읽어 정합니다(빌드 결과물에도 복사됩니다). 읽지 못하면 부팅 로그에 경고가 남고, 필드 존재 검사 없이 `serialize` 와 허용 목록으로만 판단합니다. 이름이 필드인지 관계인지 알 수 없으므로 `allowedIncludes` 와 `serializeIncludes` 가 둘 다 `'all'` 이 아니면 `select` 도 거부합니다. `serializeIncludes` 가 `'all'` 이 아니면 거기에 적힌 관계 경로만 열립니다. `serialize` 나 다른 항목이 필드를 감추고 있으면 관계에 적은 `'all'` 도 인정하지 않습니다. 관계를 돌아 같은 모델로 왔을 때 감춘 필드가 나갈 수 있기 때문입니다. 두 경로가 같은 모델인지도 알 수 없으므로, `allowedIncludes` 와 `defaultIncludes` 의 경로가 `serializeIncludes` 에 모두 적혀 있지 않으면 부팅이 실패합니다.

## 7. 에러 처리

CRUD 라우터의 에러 응답은 JSON:API v1.1 errors[] 형식을 따른다 (`crudErrorResponse.formatCrudError`). 단일 객체 `error` 필드가 아니라 `errors` 배열에 들어 있으니 클라이언트는 `errors[0].code`/`errors[0].status` 로 접근해야 한다.

### 응답 구조

```json
{
  "jsonapi": {
    "version": "1.1",
    "meta": { "implementation": "express.js-kusto v2.0" }
  },
  "errors": [
    {
      "id": "error_1731234567890_abc123",
      "links": { "about": "", "type": "" },
      "status": "400",
      "code": "VALIDATION_ERROR",
      "title": "Bad Request",
      "detail": "Invalid `client[modelName].findUnique()` invocation...",
      "source": { "parameter": "filter[id_eq]" },
      "meta": {
        "timestamp": "2025-07-14T07:47:16.694Z",
        "errorType": "PrismaClientValidationError",
        "stack": "PrismaClientValidationError: ...",
        "environment": "development"
      }
    }
  ],
  "meta": {
    "timestamp": "2025-07-14T07:47:16.694Z",
    "errorCount": 1,
    "requestInfo": { "path": "/users/invalid-id", "method": "GET" }
  },
  "links": { "self": "/users/invalid-id" }
}
```

`errors[].status` 는 JSON:API 스펙대로 **문자열**이다. 위 예시는 개발 환경의 본문이다. **프로덕션에서는 내부를 싣지 않는다**: `detail` 은 5xx 면 `Internal server error` 고정이다. 4xx 중 CRUD 엔진이 직접 지은 문장(페이지네이션 · 필터 · include · ID 불일치 · not found 등 — 내부적으로 `CrudClientError` 로 표시된 것)만 그대로 유지되고, 그 밖의 4xx — Prisma/라이브러리 예외(예: 유니크 제약 위반 409), 훅 등 사용자 코드가 던진 순수 `Error`(`statusCode` 를 달았더라도) — 는 상태 텍스트(예: `Conflict`, `Bad Request`)로 가려진다. 운영에서도 보여 줄 4xx 문장은 `HttpRejection` 으로 던진다. `errors[].meta` 는 `timestamp` 하나, `jsonapi.meta.implementation` 도 빠진다. 공개 `code` 와 `errors[].id` 는 남으며, 5xx 의 원인은 서버 로그에서 같은 id 로 찾는다. 훅(`beforeCreate` 등)에서 `HttpRejection` 을 던지면 그 **상태·`code`·문장**이 위와 같은 JSON:API `errors[]` 봉투로 나간다(예: `throw new HttpRejection(409, 'ITEM_CLOSED', '마감된 항목입니다.')` → 409, `errors[0].code = 'ITEM_CLOSED'`, `errors[0].detail` = 그 문장 — 운영에서도 유지). 단 CRUD 라우트의 봉투는 JSON:API 이므로 `HttpRejection` 의 `details` 는 실리지 않고, 5xx 로 던진 거절의 문장은 다른 5xx 와 똑같이 가려진다(상태·`code` 는 유지).

### 자주 사용되는 에러 코드 (`errorCodes.ts`)

| code | 의미 | HTTP |
|------|------|------|
| `VALIDATION_ERROR` | 쿼리/입력 검증 실패 | 400 |
| `VALIDATION_ERROR` | `validation` 스키마 위반 (필드마다 `source.pointer`) | 422 |
| `INVALID_FILTER` / `INVALID_SORT` | 잘못된 필터 값, 허용되지 않은 필터·정렬 필드 | 400 |
| `INVALID_QUERY_PARAMS` | 잘못된 `select`/`include`/`fields` | 400 |
| `INVALID_PAGE_SIZE` / `INVALID_PAGINATION_PARAMS` | 페이지 값 오류, `maxPageSize` 초과 | 400 |
| `INVALID_ATTRIBUTES` | 보낼 수 없는 속성 | 400 |
| `ID_MISMATCH` | 본문 `id` 가 URL 과 다름 | 400 |
| `OPERATION_NOT_ALLOWED` | `/atomic` 의 꺼진 액션, 허용되지 않은 `include_deleted` | 403 |
| `CONFLICT` | 삭제되지 않은 행의 recover | 409 |
| `INVALID_CONTENT_TYPE` | 쓰기 요청의 폼·`text/*` 본문 | 415 |
| `RELATIONSHIP_VIOLATION` | 필수 외래 키를 가진 자식을 관계에서 떼어냄 | 422 |
| `VALUE_OUT_OF_RANGE` | 컬럼이 담을 수 없는 수 | 422 |
| `PAGINATION_REQUIRED` | index 호출 시 페이징 파라미터 누락 | 400 |
| `INVALID_REQUEST` | 잘못된 JSON:API 요청 형식 | 400 |
| `INCLUDE_LIMIT_EXCEEDED` / `INCLUDE_DEPTH_EXCEEDED` / `INCLUDE_NOT_ALLOWED` | include 정책 위반 | 400 |
| `NOT_FOUND` / `RESOURCE_NOT_FOUND` | 리소스 없음 | 404 |
| `RELATIONSHIP_NOT_FOUND` | 관계 자원 없음 | 404 |
| `RESOURCE_DELETED` | soft delete 된 리소스 (410 Gone) | 410 |
| `INVALID_RELATIONSHIP` | 잘못된 관계 데이터 | 422 |
| `DUPLICATE_ENTRY` / `UNIQUE_CONSTRAINT_VIOLATION` | 유니크 제약 충돌 | 409 |
| `DATABASE_ERROR` | 그 외 Prisma 에러 | 500 |

전체 목록은 `src/core/lib/http/errors/errorCodes.ts` 의 `ERROR_CODES` 상수 참고.

## 8. JSON:API 와 다른 점

- `page[...]` 가 없는 목록 요청을 거부합니다.
- 생성 요청의 `data.type` 은 라우터의 타입과 달라도 받습니다.
- `/atomic` 은 `href`, `lid`, 다른 모델의 작업을 지원하지 않습니다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [🗂️ 리포지터리 패턴](./05-repository-pattern.md)  
**▶️ 다음**: [🔄 업데이트 시스템](./07-update-system.md)

