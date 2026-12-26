# 0.2.11 마이그레이션 가이드

> **0.2.10 → 0.2.11.** CRUD 라우트와 라우팅·검증에서 보호가 빠져 있던 곳을 막은 릴리스입니다. API 이름은 그대로지만 **전에는 통과하던 요청이 거부될 수 있습니다.**

## 먼저 확인할 것

1. **webpack 을 5.114.3 이상으로 올리고 운영 번들을 다시 빌드** — 5.114.0 은 빌드에 성공하면서도 변수 하나가 다른 값으로 바뀐 코드를 만들 수 있습니다. v0.2.10 의 잠금 파일이 이 버전이었고 `kusto update` 는 `package.json` 을 고치지 않으므로, 프로젝트에서 직접 `npm install -D webpack@^5.114.3` 을 실행하세요. 지금 버전은 `npm ls webpack` 으로 확인합니다.
2. **함수형 `serialize` 를 쓰는 CRUD** — 필터·정렬을 쓰려면 `allowedFilters`/`allowedSorts` 를 적어야 합니다.
3. **`page[size]` 가 1000 을 넘는 클라이언트** — `maxPageSize` 를 올리거나 나눠 읽습니다.
4. **`/atomic` 과 관계 수정을 쓰는 클라이언트** — 그 액션이 켜져 있어야 하고, 미들웨어·검증·훅이 적용됩니다.
5. **공개 API 의 soft delete** — `?include_deleted=true` 는 여전히 기본 허용입니다. 막으려면 `allowIncludeDeleted: false`.
6. **폴더 `middleware.ts`** — 이제 `route.ts` 가 없는 하위 경로에도 적용됩니다.

## 1. CRUD

자세한 규칙은 [CRUD 라우터 가이드](./06-crud-router.md)에 있습니다.

| 이전 | 0.2.11 |
|------|--------|
| 읽기 전용이어도 `/atomic` 과 관계 쓰기가 열림 | 쓰기 액션이 켜져 있을 때만 생김 |
| `/atomic` 이 미들웨어·검증·훅·serialize 를 건너뛰고 언제나 실제 삭제 | 개별 라우트와 같은 규칙, soft delete 준수 |
| `GET /:id/:relation` 이 `beforeShow` 와 soft delete 를 무시 | show 와 같은 조회를 거침 |
| 감춘 필드를 필터·정렬로 추측 가능 | 400 |
| `serializeIncludes` 가 적힌 경로에만 적용 | 같은 모델이면 다른 경로에도 적용 |
| `attributes` 로 Prisma 중첩 쓰기 가능 | 400. 관계는 `relationships` 로 |
| 삭제된 행을 수정·재삭제 가능 | 410 |
| 목록 관계에 삭제된 행이 나옴 | 같은 삭제 필드를 가진 모델이면 빠짐 |
| 정렬 없는 목록의 순서가 DB 마음대로 | 기본 키 순서. 등록 순서가 필요하면 `sort=createdAt` 처럼 적기 |
| `page[number]` 와 `page[offset]`·`page[cursor]` 를 섞으면 하나를 고름 | 400 |
| 페이지 크기 제한 없음 | 1000 (`maxPageSize`) |
| `validation.body` 가 문서 전체를 검사, 오류가 별도 형식 | `data.attributes` 검사, 422 JSON:API 오류. 최상위 `data` 키가 있는 스키마는 전처럼 문서 전체 |
| `after*` 훅의 반환값 무시 | 응답에 사용 |
| `12abc` 를 12 로 읽음 | 400 |
| 문자열 필드의 `42` 필터를 숫자로 변환 | 스키마 타입으로만 변환 |
| `resourceType` 이 무시됨 | 응답 `type` 에 반영 |
| 관계·included 의 `type` 을 이름에서 추측 | 대상 모델 이름의 소문자 |
| `nextCursor` 가 인코딩된 쪽 번호라 쓸 수 없음 | 마지막 행의 기본 키, `page[cursor]` 에 그대로 사용. `prevCursor` 는 제거 |
| 빈 `[]`·`{}` 값을 저장·응답에서 제거 | 그대로 유지 |
| 없는 단일 관계 조회가 404 | 200 `{ "data": null }` |

추가된 옵션: `scope`, `allowedFilters`, `allowedSorts`, `allowedAttributes`, `maxPageSize`, `atomic`, `maxAtomicOperations`, `softDelete.allowIncludeDeleted`.

## 2. 라우팅

- 고정 폴더가 `[param]` 폴더보다 언제나 먼저입니다(`/users/me` 가 `/users/:userId` 에 가려지지 않음). 폴더마다 라우터 하나를 부모 폴더 아래에 붙입니다.
- 폴더 미들웨어는 요청당 한 번 돌고, `req.path`·`req.baseUrl` 은 그 폴더 기준입니다. 자식 폴더의 파라미터는 보이지 않습니다(`users/middleware.ts` 에는 `req.params.userId` 가 없음). 와일드카드 폴더 아래의 폴더는 와일드카드 폴더의 미들웨어도 함께 거칩니다.
- `route.ts` 가 없는 폴더의 깨진 `middleware.ts` 도 부팅을 거부합니다. `next('router')` 는 그 폴더만 벗어납니다.
- `WITH()` 는 미들웨어 함수를 찾지 못하면 던집니다.
- `*_FILE` 기본 한도: `fields` 100, `parts` 1000, 메모리 저장은 파일당 50 MB.
- 프록시는 `..` 처럼 상위 폴더로 벗어나는 경로(`%2e%2e`, `%252e%252e`, `..;x` 포함)를 400 으로 거절합니다.
- 프록시 `target` 에 경로·쿼리·자격 증명이나 http(s) 가 아닌 스킴이 있으면 등록할 때 던집니다.

## 3. 요청 검증과 응답

- `'5abc'`, `'0x1F'`, 안전 범위 밖 정수는 422 입니다. `minLength`·`maxLength`·`default`·중첩 `properties`·`uuid` 가 실제로 적용되고, `url` 은 `protocols` 를 적지 않으면 http/https 만 받습니다.
- 선택 필드의 `''`·`null` 은 "값을 지운다" 로 `validatedData` 에 전달됩니다. `enum`·`pattern`·`email`·`uuid`·`url`·`number`·`boolean` 에서 `''` 는 거부됩니다.
- `*_VALIDATED` 응답 검증 전에 BigInt·Date·Decimal 을 문자열로 바꿉니다. 응답 스키마에 `string` 으로 적으세요. `number`·`boolean` 으로 적은 칸의 문자열은 0.2.11 ~ 0.4.0 에서는 숫자·불리언으로 바뀌어 나갑니다. 0.4.1 부터는 문자열 그대로 나가고 경고가 남습니다. 선언하지 않은 중첩 필드는 경고와 함께 빠지고, 400 이상이면 `success` 가 `false` 입니다.
- `serialize` 옵션이 핸들러의 직접 `res.json()` 에도 적용됩니다(`res.jsonp` 제외). `serialize()` 는 `toJSON()` 을 따르고 바이트를 base64 로 보냅니다.
- CRUD 가 아닌 라우트의 Prisma 오류도 원인이 요청이면 4xx 입니다(P2002 → 409, P2025 → 404).

## 4. 데이터베이스와 시작·종료

- **연결이 끊겨도 쓰기를 다시 보내지 않습니다.** 보낸 뒤 끊긴 쓰기·raw 쿼리·트랜잭션은 이미 반영됐을 수 있어 오류로 끝납니다. 아예 보내지 못한 요청(연결 거부 등)과 읽기만 다시 시도합니다.
- `getWrap()` 의 쿼리는 `await` 할 때 시작하고, `await` 하지 않아도 지금 실행 중인 동기 코드가 끝나면 스스로 시작합니다. Prisma 와 달리 `await` 를 빠뜨린 쓰기도 저장됩니다(`$transaction([...])` 이 가져간 쿼리는 트랜잭션 안에서 실행). `$transaction([...])` 에 넣을 쿼리는 그 자리에서 만드세요. 이미 시작된 쿼리를 넣으면 던집니다.
- `$transaction` 의 `retryAttempts` 는 DB 가 되돌린 경우(교착·직렬화 실패·시간 초과)에만 재시도합니다. `batchSize` 가 1 이상의 정수가 아니면 `RangeError` 입니다.
- `/healthz` 가 실제 DB 상태를 봅니다(제한 3초, 5초 캐시). 실행 중에도 503 이 될 수 있습니다. `getStatus().connected` 는 마지막 확인 결과, `isConnected()` 는 클라이언트 등록 여부입니다.
- `getWrap(...).$extends()` 가 만든 클라이언트에는 재연결이 붙지 않습니다.
- 실제 환경 변수가 `.env` 파일보다 우선합니다. 운영 번들은 셸이 `NODE_ENV` 를 주지 않으면 `.env` 에 `development` 가 적혀 있어도 `production` 으로 봅니다(`.env.prod` 를 읽음).
- 처리되지 않은 예외로 끝난 프로세스의 종료 코드는 1 입니다.
- `KEEP_ALIVE_TIMEOUT_MS=0` 이면 `headersTimeout` 은 70000 입니다.
- MySQL·SQLite 는 어댑터 패키지를 직접 설치해야 합니다(`@prisma/adapter-mariadb`, `@prisma/adapter-better-sqlite3`).

## 5. 개발 도구와 CLI

- `/docs`, `/api/schema`, `/__kusto/metrics` 는 `NODE_ENV` 가 정확히 `development` 일 때만 열립니다(`staging`·`test`·미설정은 닫힘). `npm run build` 로 만든 운영 번들에서는 `NODE_ENV` 와 무관하게 닫힙니다.
- `/api/schema` 는 localhost 에서만 답하고 프록시를 거친 요청은 거부합니다. 원격에서 써야 하면 `SCHEMA_API_ALLOW_REMOTE=true`. 앱의 CORS 미들웨어보다 먼저 답하므로 CORS 헤더가 없습니다.
- DB CLI 는 실패하거나 보안 코드를 취소하면 종료 코드 1 입니다. CI 에서 가려졌던 실패가 드러날 수 있습니다.
- `rollback` 은 지울 목록을 보여 준 뒤 보안 코드를 묻고, 이름이 여러 마이그레이션에 맞으면 멈춥니다. `--preview` 는 코드를 묻지 않습니다.
- 운영 서버에서 DB CLI 를 쓸 때는 `NODE_ENV=production` 을 지정하세요. 없으면 `.env.dev` 를 읽습니다(실행할 때 읽은 파일을 출력).
- 없어진 DB CLI 옵션: `--skip-generate`, `--to-schema-datamodel`, `--from-local-db`/`--to-local-db`, `seed --prisma`, `migrate -t init`. `migrate -t resolve` 에는 `--applied` 나 `--rolled-back` 이 필요합니다.
- `kusto update` 는 `src/core/**`(updater 와 생성 타입 제외), `docs/**`, `src/index.ts`, `bin/kusto.js` 만 씁니다. **updater 자신의 수정은 `kusto update` 로 전달되지 않습니다**([업데이트 시스템](./07-update-system.md) 참고).
- 타입 생성은 이름이 겹치거나 `*.middleware.interface.ts` 에 내보낸 인터페이스가 없으면 실패합니다.
- 제거된 내보내기: `PRISMA_SCALAR_TYPES`, `RelationshipConfigManager`, `getRelationshipManager()`.

---

## 📖 문서 네비게이션

**◀️ 이전**: [⬆️ 0.2.9 마이그레이션](./11-migration-0.2.9.md)
