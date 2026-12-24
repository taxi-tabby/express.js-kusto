# 0.2.12 마이그레이션 가이드

> **0.2.11 → 0.2.12.** 0.2.11 을 다시 점검해 찾은 문제를 고친 릴리스입니다. 대부분은 실패하던 요청이 동작하게 된 것이고, 아래 항목만 확인하면 됩니다.

## 먼저 확인할 것

1. **0.2.11 에서 `Cannot find module '@prisma/adapter-better-sqlite3'` 로 빌드가 실패해 그 패키지를 임시로 설치했다면** — SQLite 를 쓰지 않으면 지워도 됩니다.
2. **기본 키가 아닌 `primaryKey` 를 쓰는 CRUD** — 관계와 `included` 로 나온 같은 모델의 행도 이제 `id` 가 `primaryKey` 필드의 값입니다. 자기 자신을 가리키는 관계를 스키마의 기본 키(`@id`) 값으로 바꾸던 클라이언트는 응답에서 받은 `id` 를 보내야 합니다.
3. **비어 있을 수 있는 관계로 정렬하면서 `page[cursor]` 를 쓰는 클라이언트** — `page[number]` 나 `page[offset]` 으로 바꿔야 합니다.
4. **`primaryKey` 를 바꾼 CRUD 에서 `serialize` 로 `@id` 필드를 뺀 경우** — 그 필드가 이제 응답에서 실제로 빠지고 필터·정렬에도 쓸 수 없습니다. `pick` 에 적지 않은 경우도 같습니다. `serialize` 가 함수면 `allowedFilters`/`allowedSorts` 에 적어야 쓸 수 있습니다.
5. **폼으로 CRUD 에 저장하는 클라이언트** — JSON 으로 보내야 합니다.
6. **라우트 폴더의 `route.js`·`middleware.js`** — 운영 번들에서도 더 이상 읽지 않습니다. 소스로 실행할 때는 원래 읽지 않았습니다. `.ts` 로 바꾸세요.

## 1. CRUD

| 0.2.11 | 0.2.12 |
|--------|--------|
| `primaryKey: 'slug'` 여도 관계로 나온 같은 모델의 행은 `@id` 값이 `id` 라 `links.self` 가 404 | 어디서나 `slug` 값 |
| 위 설정에서 `scope` 와 `select` 를 함께 쓰면 볼 수 있는 부모도 `null` | 정상 표시 |
| 비어 있을 수 있는 관계로 정렬하고 `page[cursor]` 로 이어 읽으면 일부 행이 빠짐 | 400 `INVALID_SORT`, `nextCursor` 도 내지 않음 |
| 외래 키를 `attributes` 나 훅으로 정하고 다른 관계를 `relationships` 로 보내면 400 | 함께 쓸 수 있음. 같은 외래 키를 서로 다르게 보내면 422 |
| 필수 외래 키를 가진 자식을 관계에서 떼면 500 | 422 `RELATIONSHIP_VIOLATION` |
| 컬럼이 담을 수 없는 큰 정수를 id·필터로 보내면 500 | 400, PostgreSQL 의 `Int` 는 422 |
| 같은 리소스를 두 경로로 `select` 하면 한쪽 필드만 나옴 | 양쪽 필드 모두 |
| 응답의 `Vary: Origin` 이 지워짐 | `Vary: Origin, Accept` |
| `/atomic` 만 폼 본문을 415 로 거부 | 본문을 받는 모든 쓰기가 거부 |
| `beforeShow`·`beforeIndex` 가 관계 조건(`include.x.where`)을 정하면 show·목록에서 **`scope`·soft delete 가 빠지고**, 관계 라우트에서는 훅의 조건이 빠짐 | 언제나 모두 적용 |
| 외래 키를 상대가 가진 1:1 관계를 바꾸거나 비우면 **`scope` 밖의 행이 떨어져 나감** | 바꾸기는 422, 비우기는 그대로 둠 |
| 다른 모델의 행을 관계로 이으면(글의 `comments` 등) **`scope` 밖의 행에 속한 것도 가져옴** | 422 |
| 복합 외래 키 관계를 비우면 다른 용도와 나눠 쓰는 열까지 비우거나 500 | 그 관계만 쓰는 열을 비움 |
| `primaryKey` 를 바꿔도 `serialize` 로 뺀 `@id` 필드가 응답과 필터에 남음 | 감춰짐 |
| `primaryKey` 값이 빈 부모를 `scope` 와 함께 읽으면 400 | 정상 표시 |

자세한 규칙은 [CRUD 라우터 가이드](./06-crud-router.md)에 있습니다.

## 2. 빌드와 운영 번들

- `@prisma/adapter-better-sqlite3`(SQLite)와 `@prisma/adapter-mariadb`(MySQL)는 그 DB 를 쓰는 프로젝트에만 있으면 됩니다. 0.2.11 은 설치하지 않으면 타입 검사와 빌드가 실패했습니다. MySQL 어댑터는 설치돼 있어도 번들에서 찾지 못했는데 이것도 고쳤습니다. 번들 옆의 `node_modules` 에서 읽으므로 `dependencies` 에 설치하세요.
- `route`, `widget.js`, `app/routes` 처럼 로더가 쓰는 이름과 겹치는 라우트 폴더가 운영 번들에서도 제 핸들러와 미들웨어로 연결됩니다. 전에는 다른 폴더의 핸들러가 답하거나 부팅이 실패했습니다.
- `route.ts` 가 라우터를 내보내지 않으면 번들도 소스로 실행할 때처럼 부팅을 거부합니다. 전에는 404 였습니다.
- DB 가 없는 서비스도 빌드됩니다. `webpack.config.js` 는 `kusto update` 로 바뀌지 않으므로, 이 경우에만 `src/app/db/**/client/**` 와 `src/app/db/**/schema.prisma` 를 복사하는 두 패턴에 `noErrorOnMissing: true` 를 직접 추가하세요.
- 분산 트랜잭션이 끝난 뒤에도 준비 단계의 타이머가 남아 프로세스 종료를 늦추던 문제를 고쳤습니다.

## 3. 개발 도구

- **API 문서(`/docs`)**: 수정 요청은 바꿀 속성만 적으면 되고, 관계로 정할 수 있는 외래 키는 생성 요청의 필수 항목이 아닙니다. `BigInt` 는 문자열, `Json` 은 모든 값으로 나옵니다. 두 DB 에 이름이 같은 모델이 있으면 `{db}.{Model}` 로 구분합니다. 이 문서로 클라이언트 코드를 생성한다면 다시 생성하세요.
- **`kusto monitor`**: `.env` 의 `PORT` 를 읽습니다. 이벤트 루프 지연에서 측정 간격(20ms 이상)을 빼, 한가한 서버는 0 에 가깝게 나옵니다.
- **`npm run generate`**: `*.middleware.interface.ts` 의 주석에 적힌 인터페이스를 실제 선언으로 읽지 않습니다.
- [0.2.11 안내](./12-migration-0.2.11.md)의 `getWrap()` 설명을 바로잡았습니다. `await` 를 빠뜨린 쓰기도 저장됩니다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [⬆️ 0.2.11 마이그레이션](./12-migration-0.2.11.md)
