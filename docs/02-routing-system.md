# 02. 라우팅 시스템 (Routing System)

## 개요

Express.js-Kusto 프레임워크는 **계층적 라우팅 시스템**을 구현하여 체계적이고 유지보수가 용이한 API 구조를 제공합니다. 각 디렉토리에는 최대 2개의 파일(`route.ts`, `middleware.ts`)만이 인식되며, 이들은 계층적으로 적용됩니다.

라우트 파일은 **플루언트(Fluent) 개발론**을 기반으로 설계되어 메서드 체이닝을 통한 직관적이고 읽기 쉬운 코드 작성을 지원합니다.

## 파일 구조 규칙

### 인식되는 파일
- `route.ts`: 라우트 정의 파일 (필수)
- `middleware.ts`: 미들웨어 정의 파일 (선택사항)

### 제약사항
- 각 폴더당 위 2개 파일만 자동으로 인식됩니다
- 다른 파일명은 자동 로딩되지 않습니다 (import를 통한 참조는 가능)
- 모든 파일은 TypeScript로 작성되어야 합니다

## 동적 라우팅 (URL 파라미터)

프레임워크는 두 가지 방법으로 URL 파라미터를 정의할 수 있습니다:

### 방법: 폴더명 정의

폴더명을 사용하여 자동으로 URL 파라미터를 생성합니다:

**명명 규칙:**
1. **일반 폴더**: `foldername` → `/foldername`
2. **파라미터 폴더**: `[paramName]` → `/:paramName`
3. **한 세그먼트 파라미터**: `[^paramName]` → `/:paramName` (Express 4 시절의 `/:paramName([^/]+)` — Express 5 는 문자열 경로 안의 정규식을 거부하므로 같은 의미의 `:paramName` 이 된다)
4. **와일드카드 파라미터**: `..[^paramName]` → `/*paramName` — **한 개 이상의** 세그먼트에 매치하고, `req.params.paramName` 은 **`string[]`** 이다

> **Express 5 이행 (0.2.9, 깨지는 변경)** — 프레임워크는 Express 5(path-to-regexp v8)를 쓴다.
> - `..[^path]` 폴더의 `req.params.path` 는 이제 문자열이 아니라 **세그먼트 배열**이다: `GET /files/a/b/c` → `['a', 'b', 'c']`. 프레임워크는 이것을 문자열로 정규화하지 않는다(Express 5 의미 그대로). 문자열이 필요하면 `req.params.path.join('/')`.
> - Express 4 의 `:path*` 는 0 개 세그먼트(`/files`)에도 매치했지만, `*path` 는 한 개 이상이어야 한다. `/files` 자체에 응답하려면 `files/route.ts` 를 따로 둔다.
> - 코드로 등록하는 경로(`options.path`)도 Express 5 문법을 따른다: 이름 없는 `*`, `?`(선택 파라미터 → `{/:x}`), 문자열 안의 정규식 `(...)` 은 거부된다. 와일드카드는 `/*name`, 선택 구간은 `{...}`.
> - 슬러그 `'*'` (`GET_SLUG(['id', '*'])`)는 `/:id/*wildcard` 가 되어 `req.params.wildcard` 가 `string[]` 이다. `NOTFOUND` 는 `/{*notFound}` 로 등록되어 마운트 루트와 모든 하위 경로를 잡는다.
> - query 는 Express 4 와 같이 `'extended'`(qs) 로 파싱된다(Core 가 설정 — Express 5 기본값 `'simple'` 이 아님). `filter[name]=a` → `{ filter: { name: 'a' } }`.
> - body-parser 2: 본문이 없거나 Content-Type 이 맞지 않으면 `req.body` 는 `{}` 가 아니라 **`undefined`** 다. 핸들러에서 `req.body.x` 를 바로 읽지 말고 `req.body?.x` 로 읽는다(`*_VALIDATED` 는 빈 본문으로 보고 422 를 준다).
> - **깨진 라우트 파일은 부팅을 멈춘다.** 위 문법을 어긴 `route.ts`(또는 던지는 폴더 `middleware.ts`)가 하나라도 있으면 서버는 뜨지 않고 `BOOT REFUSED` 로 실패한 파일을 모두 나열한다(그 라우트만 조용히 404 가 되지 않는다). `docs/01-core-architecture.md` 의 부팅 정책 참고.
> - 핸들러가 reject 한 Promise 는 Express 5 가 에러 미들웨어로 넘긴다. `req.query` 는 읽기 전용 getter 이며 `res.status()` 는 100–999 정수가 아니면 던진다.

**매칭 순서:** 같은 부모 아래에서는 고정 폴더 → `[param]` → `..[^wildcard]` 순으로 맞춰 보고, 폴더 자신의 `route.ts` 는 하위 폴더 뒤에 옵니다. 그래서 `users/me/` 는 `users/[userId]/` 보다, 하위 폴더는 부모 `route.ts` 의 `NOTFOUND` 보다 먼저 매치됩니다. 같은 이유로 부모 `route.ts` 에 `{ path: '/me' }` 로 적은 경로는 옆의 `[userId]/` 폴더에 가려지므로 `me/route.ts` 폴더로 만드세요. 부모 `route.ts` 의 `USE()` 는 하위 폴더에 적용되지 않습니다 — 하위까지 막으려면 폴더의 `middleware.ts` 를 쓰세요.

**예시 구조:**
```
src/app/routes/
├── users/
│   ├── route.ts                    # /users
│   └── [userId]/
│       ├── route.ts                # /users/:userId
│       └── posts/
│           ├── route.ts            # /users/:userId/posts
│           └── [postId]/
│               └── route.ts        # /users/:userId/posts/:postId
├── api/
│   └── [^version]/                 # /api/:version - 한 세그먼트
│       └── route.ts
└── files/
    └── ..[^path]/                  # /files/*path - 와일드카드 (req.params.path: string[])
        └── route.ts
```

### 방법: 코드로 받기

코드에서 직접 슬러그를 정의할 수도 있습니다:

```typescript
// 코드에서 직접 파라미터 정의
router.GET_SLUG(["userId", "postId"], async (req, res, injected, repo, db) => {
    const { userId, postId } = req.params;
    // 처리 로직...
});
```

## 라우트 파일 (route.ts)

### 기본 구조 및 플루언트 API

라우트 파일은 **플루언트(Fluent) 개발론**을 기반으로 설계되어 메서드 체이닝을 통한 직관적이고 읽기 쉬운 코드 작성을 지원합니다:

```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'

const router = new ExpressRouter();

// 플루언트 방식으로 라우트 정의
// WITH() 는 바로 다음에 등록되는 라우트 1건에만 붙는다 — 라우트마다 그 앞에 쓴다.
router
    .WITH('authJwtRequired')
    .GET_VALIDATED(requestConfig, responseConfig, handler)
    .WITH('authJwtRequired')
    .POST_VALIDATED(requestConfig, responseConfig, handler);

export default router.build();
```

### HTTP 메서드

#### 1. 기본 HTTP 메서드

```typescript
// GET 요청
router.GET(async (req, res, injected, repo, db) => {
    return res.render('index', { 
        CONST_VERSION_NAME: `1.0.0-kusto`,
    });
});

// POST, PUT, DELETE, PATCH 등
router.POST(async (req, res, injected, repo, db) => {
    // 처리 로직
});

// 체이닝 가능
router
    .GET(getHandler)
    .POST(postHandler)
    .PUT(putHandler);
```

이 메서드들에서 `serialize` 를 지정하지 않은 핸들러가 돌려준 값은 전송되지 않으므로 `res.json()` 으로 응답하세요. 응답을 시작하지 않은 채 객체나 배열을 돌려주면 라우트마다 한 번 경고 로그를 남깁니다. `*_VALIDATED` 는 돌려준 값을 보냅니다.

#### 1-1. 명시적 경로 (`options.path`)

동사 메서드(`GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`)와 `*_VALIDATED` · `*_FILE` 계열은 마지막 옵션 인자의 `path` 로 리터럴 세그먼트를 포함한 경로를 받습니다. 미지정 시 `/` 입니다.

```typescript
// GET /:id/manifest — req.params.id 사용 가능
router.GET(manifestHandler, { path: '/:id/manifest' });

// *_VALIDATED 도 같은 필드로 경로를 받는다
router.GET_VALIDATED(requestConfig, responseConfig, statusHandler, { path: '/status' });
```

- `*_SLUG` / `*_SLUG_VALIDATED` 계열은 경로를 슬러그 배열로 만들므로 `options.path` 를 함께 주면 **등록 시점에 에러**가 납니다(두 경로 소스 중 무엇이 이겼는지 모르는 404 대신 즉시 실패).
- `path` 는 OpenAPI 문서에도 그대로 반영됩니다.

#### 1-2. HEAD

Express 는 HEAD 요청을 같은 경로의 GET 핸들러로 자동 응답합니다(본문만 뺌). 응답이 "본문 없는 GET" 과 달라야 할 때만 `HEAD()` 를 명시 등록합니다. HEAD 응답에는 본문이 없으므로 상태 코드를 직접 정하고 아무것도 반환하지 않습니다(`serialize` 옵션 없음).

```typescript
// 같은 경로의 GET 보다 먼저 등록해야 한다 — 먼저 등록된 GET 라우트가 HEAD 도 받기 때문
router
    .HEAD(async (req, res) => {
        res.status(405).end();
    })
    .GET(getHandler);
```

#### 1-3. 부모 경로 파라미터 (`mergeParams`)

`ExpressRouter` 는 `Router({ mergeParams: true })` 로 만들어지므로, 폴더 컨벤션의 부모 세그먼트 파라미터가 하위 `route.ts` 핸들러의 `req.params` 에 보입니다.

```typescript
// src/app/routes/parents/[parentId]/children/route.ts
router.GET(async (req, res) => {
    const { parentId } = req.params; // 부모 마운트 경로의 :parentId
});
```

#### 2. 슬러그 기반 라우트 (코드 정의)

```typescript
// 단일 파라미터
router.GET_SLUG(["userId"], async (req, res, injected, repo, db) => {
    const userId = req.params.userId;
    // 처리 로직
});

// 여러 파라미터
router.GET_SLUG(["userId", "postId"], async (req, res, injected, repo, db) => {
    const { userId, postId } = req.params;
    // 처리 로직
});
```

#### 3. 검증된 라우트 (Validated Routes)

플루언트 API의 핵심 기능으로, 요청/응답 검증과 자동 문서화를 제공합니다:

> **⚠️ 중요**: `_VALIDATED` 메서드를 사용할 때는 정의된 요청 파라미터와 상태 코드별 응답을 **반드시** 준수해야 합니다. 구현이 누락되거나 실제 반환값이 스키마와 다를 경우 경고나 에러가 발생합니다.

```typescript
router
    .POST_VALIDATED(
        // 요청 검증 설정 - 이 스키마에 맞는 데이터만 허용
        {
            body: {
                email: { type: 'email', required: true },
                password: { type: 'string', required: true, minLength: 8 }
            },
            query: {
                remember: { type: 'boolean', required: false }
            }
        },
        // 응답 스키마 정의 - 정의된 모든 상태코드에 대한 응답 구현 필수
        {
            200: {
                success: { type: 'boolean', required: true },
                accessToken: { type: 'string', required: true },
                refreshToken: { type: 'string', required: true },
                user: {
                    type: 'object',
                    required: true,
                    properties: {
                        uuid: { type: 'string', required: true },
                        email: { type: 'string', required: true }
                    }
                }
            },
            400: {
                error: { type: 'string', required: true },
                details: { type: 'array', required: false }
            },
            401: {
                error: { type: 'string', required: true }
            }
        },
        // 핸들러 함수 - 모든 정의된 응답 케이스를 구현해야 함
        async (req, res, injected, repo, db) => {
            const data = req.validatedData; // 검증된 데이터만 사용
            
            try {
                // 비즈니스 로직...
                
                // 200 응답 - 스키마와 정확히 일치해야 함
                return {
                    success: true,
                    accessToken: "generated_token",
                    refreshToken: "generated_refresh_token",
                    user: { 
                        uuid: "user_uuid", 
                        email: data.body.email 
                    }
                };
            } catch (error) {
                // 401 응답 예시
                if (error.type === 'UNAUTHORIZED') {
                    res.status(401);
                    return {
                        error: '인증에 실패했습니다'
                    };
                }
                
                // 400 응답 예시
                res.status(400);
                return {
                    error: '요청 처리 중 오류가 발생했습니다',
                    details: [error.message]
                };
            }
        }
    );
```

**필드 규칙** (`body` · `query` · `params` · 응답 스키마 공통)

| 항목 | 동작 |
|------|------|
| `type` | `string` · `number` · `boolean` · `array` · `object` · `email` · `url` · `uuid` · `file` · `binary` · `buffer` |
| `number` · `boolean` | 문자열은 **전체가** 숫자(10진수) 또는 `true`/`false` 일 때만 변환해 `req.validatedData` 에 넣습니다. `'5abc'` · `'0x1F'` · 안전 범위를 넘는 정수는 422 입니다. |
| `min` · `max` | 숫자는 값, 문자열·배열은 길이. `minLength` · `maxLength` 는 언제나 길이입니다. |
| `pattern` | 변환 전 원래 문자열에 적용합니다. |
| `enum` | 허용 값 목록. 배열 필드는 원소마다 검사합니다. 문자열, 숫자, 불리언을 적습니다. |
| `default` | 값이 없을 때만 채웁니다(`null` · `''` 는 보낸 값입니다). |
| `properties` | `object` 의 하위 필드까지 검증합니다. 오류는 `address.zip` 처럼 점 경로로 나오고, 선언하지 않은 하위 필드는 버립니다. |
| `items` | `array` 의 원소를 필드 하나처럼 검증합니다. `items` 가 없으면 원소는 보지 않습니다. 아래 "배열 원소" 를 보세요. |
| `url` | http/https 만 받습니다. 다른 스킴은 `protocols: ['ftp']` 처럼 지정합니다. |
| `sensitive` · `confidential` | 검증 오류에 값 대신 `[REDACTED]` 를 싣습니다. |

**타입:** `req.validatedData` 의 타입은 스키마에서 나옵니다. `enum: ['admin', 'user']` 는 `'admin' | 'user'` 가 되고, `properties` 를 적은 객체는 하위 필드까지 타입이 붙습니다. `properties` 가 없는 객체는 `any` 입니다. 객체와 그 안의 선택 필드는 `null` 도 통과하므로 `null` 이 타입에 들어갑니다.

서비스나 테스트에서 같은 타입을 쓰려면 스키마를 `satisfies Schema` 로 따로 적고 `ValidatedData` 로 꺼냅니다.

```typescript
import { ExpressRouter, type Schema, type ValidatedData } from '@core/index';

const createUser = {
    name: { type: 'string', required: true },
    role: { type: 'string', enum: ['admin', 'user'], default: 'user' },
} satisfies Schema;

type CreateUser = ValidatedData<typeof createUser>; // { name: string; role: 'admin' | 'user' }

router.POST_VALIDATED({ body: createUser }, response, async (req) => save(req.validatedData.body));
```

`const createUser: Schema = {...}` 로 적으면 필드의 종류를 알 수 없어 모두 `any` 가 됩니다.

**배열 원소(`items`):**

```typescript
tags: { type: 'array', maxLength: 20, items: { type: 'string', maxLength: 30 } },
rows: {
    type: 'array',
    required: true,
    items: { type: 'object', properties: { id: { type: 'number', required: true } } }
}
```

- `req.validatedData.body.rows` 의 타입은 `{ id: number }[]` 가 되고, `/docs` 에도 원소의 스키마가 나옵니다. `items` 가 없는 배열은 지금처럼 `any[]` 입니다.
- 오류는 `tags[1]`, `rows[0].id` 처럼 위치로 나옵니다. 배열 하나에서 원소 오류가 20개 모이면 검사를 멈춥니다.
- 길이를 먼저 검사하므로 `maxLength` 를 적으면 너무 긴 배열은 원소를 보지 않고 거절합니다.
- `null` 원소는 거절합니다. 받으려면 `items` 에 `required: false` 를 적습니다.
- 요청의 빈 문자열 원소는 `string` 일 때만 받으며, `minLength` · `pattern` · `custom` 같은 규칙도 적용합니다. 아래 "선택 필드 비우기" 는 원소에 적용되지 않습니다.
- 전에는 `items` 를 적어도 무시했습니다. 이미 적어 둔 라우트가 있다면 이제 검사하므로, 맞지 않는 요청은 422 가 되고 맞지 않는 응답은 500 이 됩니다.

**검증 실패(422):** 어느 필드가 틀렸는지는 모든 환경에서 알립니다. 보낸 값과 이유가 담긴 `details` 는 `NODE_ENV=development` 에서만 나갑니다.

```json
{
    "success": false,
    "error": {
        "message": "Validation failed",
        "code": "VALIDATION_ERROR",
        "fields": [{ "source": "body", "field": "tags[1]" }]
    },
    "timestamp": "..."
}
```

**선택 필드 비우기:** 필수가 아닌 필드는 `null` 과 빈 문자열 `''` 을 "이 필드를 비운다" 는 값으로 받아 `validatedData` 에 그대로 넣습니다. 단 `enum` · `pattern` 이 있거나 타입이 `email` · `uuid` · `url` · `number` · `boolean` 인 필드, `properties` 를 적은 객체, `items` 를 적은 배열은 `''` 을 거절합니다(`null` 은 통과). 그러니 핸들러는 "안 보냄"(`undefined`)과 "비움"(`null` · `''`)을 구분해 처리하세요.

**응답:** BigInt · Date · Decimal 은 문자열로, `Buffer` 는 base64 로 바뀐 **뒤에** 검증됩니다(스키마에는 `string` 으로 적습니다). 배열을 돌려주면 원소마다 스키마를 적용합니다. `number`·`boolean` 으로 적은 칸에 `"0.10"`·`"true"` 같은 문자열을 돌려주면 **바꾸지 않고 문자열 그대로** 보내며, 스키마와 다르다는 경고를 필드마다 한 번 남깁니다(요청 값은 스키마의 타입으로 바뀝니다). 봉투의 `success` 는 상태 코드가 400 미만일 때만 `true` 입니다. 최상위에 선언하지 않은 필드가 있으면 500, 중첩 객체의 그런 필드는 경고를 남기고 뺍니다. `properties` 가 없는 객체와 `items` 가 없는 배열은 안을 보지 않으므로 그대로 나갑니다.

**응답 검증은 핸들러가 끝난 뒤에 합니다.** 스키마와 다르거나 선언하지 않은 상태 코드면 500 이 나가지만, 핸들러가 DB 에 쓴 내용은 되돌아가지 않습니다. 어긋남은 컴파일할 때 찾는 편이 낫습니다. 응답 설정을 `satisfies ResponseConfig` 로 선언하고 반환값에 `ResponseBody` 를 붙이세요.

```typescript
import { ExpressRouter, type ResponseBody, type ResponseConfig } from '@core/index';

const response = {
    200: { id: { type: 'string', required: true }, name: { type: 'string' } }
} satisfies ResponseConfig;

new ExpressRouter().GET_VALIDATED({}, response, async () => {
    return { id: '1', name: 'kim' } satisfies ResponseBody<typeof response, 200>;
});
```

빠진 필수 필드, 다른 타입, 선언하지 않은 필드와 상태 코드가 컴파일 오류가 됩니다. 목록은 `ResponseBody<typeof response, 200>[]` 로 적습니다. 단 `{ ...user }` 나 변수에 들어 있는 **선언하지 않은 필드는 TypeScript 가 알려 주지 않습니다.** DB 행을 그대로 돌려준다면 `{ serialize: { pick: ['id', 'name'] } }` 로 보낼 필드를 고르세요. `serialize` 는 검증보다 먼저 적용됩니다.

**오류 응답**은 `res.status()` 로 만들기보다 `throw new HttpRejection(404, 'NOT_FOUND', '...')` 로 던지는 편이 간단합니다. 응답 설정에 적지 않은 상태 코드도 그대로 나갑니다.

**선언만 하고 쓰지 않은 상태 코드:** 운영이 아닌 환경에서 시작할 때 핸들러 소스를 훑어, 응답 설정에 있는데 핸들러에 없는 상태 코드를 경고합니다. `STRICT_STATUS_CODE_CHECK=true` 면 경고에 그치지 않고 그 라우트가 500 으로 답합니다. 소스에서 알아보지 못하는 코드(서비스가 던지는 상태 코드, 복잡한 식으로 계산한 코드)는 응답 설정에 `__skipImplementationCheck: [409]` 로 적습니다.

**응답 정제(`serialize`):** 핸들러가 값을 돌려주든 `res.json()` 을 직접 부르든 똑같이 적용됩니다. 상태가 400 이상인 본문은 건드리지 않습니다.

#### 4. 미들웨어 체이닝 (`WITH()` 는 라우트 단위)

`WITH(name, params?)` 는 **바로 다음에 등록되는 라우트 1건**에만 붙습니다(0.2.9 의 깨지는 변경 — 이전에는 파일 전체에 걸렸습니다). 연속한 `WITH()` 는 순서대로 같은 다음 라우트에 붙습니다.

```typescript
router
    .WITH('corsHandler')                    // CORS 처리
    .WITH('auditLog', { action: 'create' }) // 파라미터를 받는 미들웨어
    .WITH('authJwtRequired')                // JWT 인증 (인증 가이드 참고)
    // 참고: 프레임워크 기본 제공 CSRF 미들웨어는 제거되었습니다.
    // 쿠키 기반 인증(credentials)을 사용한다면 앱에서 직접 csrf 라이브러리를
    // (예: csrf-csrf double-submit 토큰) middleware.ts 에 등록하세요.
    .POST_VALIDATED(requestConfig, responseConfig, handler)   // ← 위 세 WITH() 는 여기까지만
    .WITH('corsHandler')                    // GET 에도 걸려면 GET 앞에 다시 쓴다
    .GET_VALIDATED(getRequestConfig, getResponseConfig, getHandler);
```

규칙:

- `WITH()` 가 큐에 쌓은 미들웨어는 다음 라우트 등록(동사 · `*_SLUG` · `*_VALIDATED` · `*_FILE` · `NOTFOUND` · `STATIC*` · `MIDDLE_PROXY_ROUTE*` · 확장 메서드)이 통째로 소비합니다.
- `CRUD()` 와 확장 메서드(예: `GET_REACT`)는 한 번의 호출로 여러 라우트를 만들므로, 앞선 `WITH()` 는 **생성되는 라우트 전체**에 붙습니다. CRUD 의 특정 액션만 거르려면 `options.middleware.{index,show,...}` 를 씁니다.
- 미들웨어가 실행할 함수를 하나도 내놓지 않으면(빈 객체, 메서드가 prototype 에만 있는 클래스 인스턴스) `WITH()` 가 즉시 던집니다. `*.middleware.ts` 의 팩토리는 `async` 여도 됩니다.
- 두 번째 인자(파라미터)는 가드의 형태(3-인자 · 6-인자 · `injectedMiddleware`)와 무관하게 `req.with` 로 전달됩니다.
- 어떤 라우트에도 소비되지 않은 `WITH()` 가 남은 채 `build()` 하면 `[kusto] WITH() ...` 에러를 던집니다(조용히 사라지는 가드를 부팅 실패로 바꿈).
- **`WITH()` 와 그 라우트 사이에 `USE()` / `MIDDLEWARE()` / `USE_HANDLER()` 를 부르면 즉시 던집니다.** 이 셋은 라우터 수준에 바로 등록되므로 `WITH('auth').MIDDLEWARE(loadX).GET(h)` 는 `loadX` 가 `auth` 보다 **먼저** 돌게 됩니다(가드 순서 역전). `USE()`/`MIDDLEWARE()` 를 `WITH()` 앞에 두거나, 그 미들웨어를 `WITH()` 로 적용하세요.
- `WITH()` 로 건 일반 Express 미들웨어가 `async` 이면 그 거절(`throw`)은 전역 에러 핸들러로 갑니다 — `throw new HttpRejection(401, ...)` 은 401 로 답하고, 그 밖의 오류는 500(운영에서는 가린 문장)입니다.
- **보호된 라우트 뒤의 무보호 라우트는 `build()` 에서 거부됩니다(fail closed).** 0.2.8 까지 쓰인 `router.WITH('authJwtRequired').GET(a).POST(b)` 같은 파일은 업데이트 후 `b` 가 조용히 인증을 잃게 되므로, 한 라우터에서 `WITH()` 를 소비한 라우트 등록 **뒤에** `WITH()` 없이 등록된 라우트가 있으면 `build()` 가 `[kusto] ...` 에러로 그 라우트들(`POST /` 처럼 `METHOD 경로`, CRUD 는 `CRUD <모델>`, 확장은 메서드 이름)을 나열합니다. 해결은 둘 중 하나입니다.
  - 파일 전체를 보호하려던 것이면 → `USE()`/`MIDDLEWARE()` 또는 폴더 `middleware.ts` 로 옮깁니다(아래 4-1).
  - 정말 라우트 단위가 의도라면 → `new ExpressRouter({ withScope: 'route' })` 로 명시해 검사를 끕니다.
  - 첫 보호 라우트보다 **앞에** 등록된 무보호 라우트는 검사 대상이 아닙니다. `USE()`/`MIDDLEWARE()`/`USE_HANDLER()` 는 라우트 등록으로 세지 않으며, `CRUD()`/확장 메서드 호출은 1건으로 셉니다.
- `STATIC` / `STATIC_SLUG` / `MIDDLE_PROXY_ROUTE*` 는 `router.use()` 기반이라 그 경로 접두사로 들어오는 **모든 요청**에 먼저 실행됩니다. 따라서 그 앞의 `WITH()` 는 정적 파일이나 프록시가 처리하지 않고 **뒤 라우트로 흘러가는 요청에도** 적용됩니다(덜 막는 쪽이 아니라 더 막는 쪽 — fail closed).
- `CRUD()`/확장 메서드가 `WITH()` 큐를 받은 상태에서 내부적으로 `router.route(path)` 를 직접 쓰면 큐를 붙일 수 없으므로 `[kusto] ...` 에러를 던집니다(`router.<verb>(path, ...)` 를 쓰세요).

```typescript
// 라우트 단위 WITH() 가 의도일 때 — 보호 없는 라우트가 보호된 라우트 뒤에 와도 허용
const router = new ExpressRouter({ withScope: 'route' });
router
    .WITH('authJwtRequired')
    .POST(createHandler)                       // 보호
    .GET(publicListHandler, { path: '/public' }); // 의도적으로 공개
```

#### 4-1. 파일 전체에 미들웨어 걸기 — `USE()` / `middleware.ts`

한 `route.ts` 의 모든 라우트(또는 폴더 전체)에 걸고 싶다면 `WITH()` 가 아니라 다음을 씁니다.

- **같은 파일의 모든 라우트**: 파일 맨 앞에서 `USE(fn)`(일반 Express 미들웨어) 또는 `MIDDLEWARE(fn)`(6-인자 프레임워크 미들웨어). 이들은 즉시 `router.use()` 로 등록되므로 **그 뒤에 등록되는** 라우트 전체에 적용됩니다.
- **폴더와 그 하위 경로 전체**: 해당 폴더의 `middleware.ts`(아래 "미들웨어 파일" 절).

```typescript
// 이전(0.2.8 이하) — WITH() 가 파일 전체에 걸렸다
router.WITH('authJwtRequired').GET(listHandler).POST(createHandler);

// 이후 — 라우트마다 WITH() 를 쓴다
router
    .WITH('authJwtRequired').GET(listHandler)
    .WITH('authJwtRequired').POST(createHandler);

// 또는 파일 전체: 폴더 middleware.ts 에 인증 미들웨어를 두거나, 파일 맨 앞에서 USE()/MIDDLEWARE()
router
    .MIDDLEWARE(requireAuth)
    .GET(listHandler)
    .POST(createHandler);
```

#### 5. 특수 라우트 메서드

```typescript
// 404 핸들링
router.NOTFOUND((req, res) => {
    res.status(404).json({ 
        error: "요청한 리소스를 찾을 수 없습니다",
        path: req.path 
    });
});

// 파일 업로드 (단일)
router.POST_SINGLE_FILE(storage, 'avatar', async (req, res, injected, repo, db) => {
    const file = req.file; // 업로드된 파일
    // 파일 처리 로직...
});

// 파일 업로드 (필드별)
router.POST_FIELD_FILE(storage, [
    { name: 'avatar', maxCount: 1 },
    { name: 'documents', maxCount: 5 }
], async (req, res, injected, repo, db) => {
    const files = req.files; // 업로드된 파일들
    // 파일 처리 로직...
});
```

### 핸들러 함수 매개변수

모든 핸들러 함수는 다음 5개의 매개변수를 받습니다:

- `req`: Express Request 객체 (확장됨)
- `res`: Express Response 객체  
- `injected`: 의존성 주입된 모듈들
- `repo`: Repository Manager 인스턴스
- `db`: Prisma Manager 인스턴스

```typescript
async (req, res, injected, repo, db) => {
    // 기본 제공되는 매개변수 사용 (권장)
    const jwt = injected.authJwtExport;
    const logger = injected.loggerService;
    
    const userRepo = repo.getRepository('accountUser');
    const postRepo = repo.getRepository('post');
    
    const users = await db.getClient('user').user.findMany();
    
    // URL 파라미터 접근 (폴더명 또는 코드 정의)
    const { userId, postId } = req.params;
    
    // 검증된 데이터 접근 (_VALIDATED 메서드에서만)
    const validatedData = req.validatedData;
    
    // req.kusto는 선택사항 (특별한 경우에만 사용)
    // const kustoManager = req.kusto;
}
```

### Request 객체 확장 기능

Express Request 객체는 프레임워크에 의해 다음과 같이 확장됩니다:

#### req.kusto - Kusto Manager 접근

모든 Express Request 객체에서 `req.kusto`를 통해 Kusto Manager에 접근할 수 있습니다:

```typescript
// 라우트 핸들러에서
router.GET(async (req, res, injected, repo, db) => {
    // Kusto Manager는 리소스 총괄 접근 인스턴스
    const kustoManager = req.kusto;
    
    // 모듈 접근
    const authModule = req.kusto.getModule('authJwtExport');
    
    // 데이터베이스 클라이언트 접근
    const userClient = req.kusto.db.getClient('user');
    const tempClient = req.kusto.db.getClient('temporary');
    
    // Repository 접근
    const userRepo = req.kusto.getRepository('accountUser');
});

// 미들웨어에서도 동일하게 접근 가능
export default [
    (req: Request, res: Response, next: NextFunction) => {
        // 미들웨어에서도 Kusto Manager 접근 가능
        const kustoManager = req.kusto;
        
        // 로깅, 인증, 권한 확인 등에 활용
        const logger = kustoManager.getModule('loggerService');
        logger.info(`Request to ${req.path}`, {
            method: req.method,
            ip: req.ip,
            userAgent: req.get('User-Agent')
        });
        
        next();
    }
];
```

#### req.validatedData - 검증된 데이터

`_VALIDATED` 메서드를 사용한 라우트에서만 사용 가능합니다:

```typescript
router.POST_VALIDATED(
    {
        body: { email: { type: 'email', required: true } },
        query: { page: { type: 'number', required: false, default: 1 } }
    },
    responseConfig,
    async (req, res, injected, repo, db) => {
        // 검증되고 타입이 보장된 데이터
        const email = req.validatedData.body.email;    // string (email format)
        const page = req.validatedData.query.page;     // number (default: 1)
        
        // 원본 데이터에도 여전히 접근 가능
        const rawBody = req.body;
        const rawQuery = req.query;
    }
);
```

> **💡 참고**: Kusto Manager는 프레임워크의 핵심 리소스 관리자로, 모든 모듈, 데이터베이스 클라이언트, 서비스에 대한 통합 접근점을 제공합니다.

## 미들웨어 파일 (middleware.ts)

### 기본 구조

각 폴더의 `middleware.ts`는 해당 경로와 하위 경로에 적용되는 미들웨어를 정의합니다.

- 요청당 **한 번만** 실행되며, `route.ts` 가 없는 하위 경로로 온 요청에도 적용됩니다.
- `req.path` · `req.baseUrl` 은 **그 폴더 기준**입니다(`admin/middleware.ts` 에서 `/admin/users` 의 `req.path` 는 `/users`). 전체 경로는 `req.originalUrl` 로 읽습니다.
- 하위 폴더의 파라미터는 아직 보이지 않습니다(`users/middleware.ts` 에는 `req.params.userId` 가 없음). 필요하면 `users/[userId]/middleware.ts` 에 둡니다.
- 인자가 4개(`err, req, res, next`)인 함수는 그 폴더 아래에서 난 오류의 처리기로 등록됩니다.

```typescript
import { Request, Response, NextFunction } from "express";
import { log } from "@ext/winston";

export default [
    (req: Request, res: Response, next: NextFunction) => {
        // 미들웨어 로직 — winston 로거 사용 (프레임워크 컨벤션)
        log.Info(`요청 경로: ${req.path}`);
        next();
    },

    (req: Request, res: Response, next: NextFunction) => {
        // 다음 핸들러로 값을 넘기려면 declaration merging 으로 Request 를 확장하거나
        // (권장) WITH 미들웨어 체인을 사용해 req.with.<name> 슬롯을 활용한다.
        (req as any).customData = "some data";
        next();
    }
];
```

### 최상위 미들웨어 (src/app/routes/middleware.ts)

전역 미들웨어는 **소유 주체**에 따라 두 계층으로 나뉩니다.

#### 1. 프레임워크 필수 미들웨어 (Core 소유 · 항상 적용 · app 에 없음)

프레임워크가 정상 동작하려면 반드시 필요한 미들웨어로, **Core 가 직접 등록**합니다. `src/app` 에 두지 않으므로 사용자가 실수로 지우거나 순서를 깨뜨릴 수 없고, 프레임워크 업데이트로 함께 갱신됩니다.

- **`req.kusto` 주입**(`kustoInitMiddleware`): 모든 요청에 통합 리소스 접근 facade 제공 (라우트보다 먼저)
- **클라이언트 IP 해석**(`clientIpMiddleware`): `req.ip` 를 **명시된 신뢰 경로**에서만 정한다 — `TRUSTED_CLIENT_IP_HEADER` 로 지정한 헤더 하나 → Express `trust proxy` 값(홉 1 = XFF 가장 오른쪽) → 소켓 주소 순이며, 셋 모두 `net.isIP` 를 통과한 값만 쓴다. CF-Connecting-IP · True-Client-IP · X-Real-IP · X-Forwarded-For 는 요청자가 위조할 수 있으므로 **기본으로 신뢰하지 않는다**(0.2.9 의 깨지는 변경). 프록시가 둘 이상인 배포(CDN → 플랫폼 엣지 → 앱)는 가장 가까운 프록시가 *덮어쓰는* 헤더를 `TRUSTED_CLIENT_IP_HEADER` 에 지정한다. 프로세스마다 프록시 헤더를 실은 처음 5개 요청은 주소 없이 모양만 `client-ip topology sample` 로 Info 로그에 남는다
- **전역 에러 핸들러**(`globalErrorMiddleware`, 4-arg): 모든 라우트/미들웨어 에러를 포착해 `NODE_ENV` 기준으로 민감정보를 redaction 한 JSON:API 응답으로 변환 (**라우트 뒤 맨 마지막**에 마운트)

> 이 미들웨어들은 `@lib/http/routing/{frameworkMiddleware,clientIpMiddleware}.ts` 에 있으며 core 와 함께 배포·업데이트됩니다.

#### 2. 정책 스택 (`defaultGlobalMiddleware()` · 교체 가능)

보안/파싱/로깅 정책으로, 합리적 기본값을 제공하되 사용자가 조정·교체할 수 있습니다. `@core/index` 에서 `defaultGlobalMiddleware()` 로 가져옵니다(순서대로 적용).

helmet(보안 헤더) → CORS(`CORS_WHITELIST` 화이트리스트) → 쿠키 파싱 → 본문 파싱(JSON + URL-encoded, 1mb, `application/vnd.api+json`) → 요청 로깅(`Footwalk`)

`src/app/routes/middleware.ts` 는 **얇고 선택적인** 사용자 파일입니다.

```typescript
import { defaultGlobalMiddleware } from '@core/index';

export default [
    ...defaultGlobalMiddleware(),
    // ↓ 여기에 프로젝트 전역 미들웨어를 추가하세요.
];
```

- **파일이 없거나 정책 미들웨어가 0개면** 로더가 `defaultGlobalMiddleware()` 기본을 자동 적용합니다(안전한 기본값).
- 정책을 조정하려면 옵션을 넘깁니다: `defaultGlobalMiddleware({ corsWhitelist, bodyLimit, cookieSecret, helmet, disableRequestLog })`.
- 본문이 `bodyLimit`(기본 1mb)을 넘으면 413 입니다. 본문은 인증보다 먼저 메모리에 읽히므로 필요한 만큼만 올리세요(`bodyLimit: '10mb'`). 파일은 `*_FILE` 라우트로 받으며 이 한도와 관계없습니다.
- 쿠키 기반 인증(credentials)을 사용한다면 CSRF 대응을 이곳에서 직접 추가하세요(프레임워크 기본 CSRF 미들웨어는 제공하지 않습니다).

#### 실효 요청 순서

```
req.kusto → clientIp → helmet → CORS → cookie → body → 요청 로깅 → (폴더/WITH 미들웨어) → 라우트 → 전역 에러 핸들러
```

앞의 두 단계(`req.kusto`/clientIp)와 마지막 단계(전역 에러 핸들러)는 Core 소유, 가운데 정책 스택은 app 의 `middleware.ts`(또는 그 기본값)입니다.

### 계층적 미들웨어 적용

미들웨어는 계층적으로 적용됩니다:

0. **Core 필수 미들웨어** (`req.kusto` 주입 · clientIp) — Core 가 최우선 등록 (app 에 없음)
1. **최상위 정책 미들웨어** (`src/app/routes/middleware.ts`, 없으면 `defaultGlobalMiddleware()` 기본)
2. **폴더별 미들웨어** (해당 경로의 `middleware.ts`)
3. **라우트 레벨 미들웨어** (WITH 메서드로 추가된 미들웨어 — 바로 다음 라우트 1건에만 적용)

그리고 모든 라우트 등록 이후 **전역 에러 핸들러**가 맨 마지막에 적용됩니다.

예시 구조:
```
src/app/routes/
├── middleware.ts          # 모든 요청에 적용
├── route.ts              # 루트 라우트
└── authorities/
    ├── middleware.ts      # /authorities/* 요청에 적용
    └── signin/
        ├── middleware.ts  # /authorities/signin/* 요청에 적용
        └── route.ts      # /authorities/signin 라우트
```

## 실제 사용 예시

### 1. 루트 라우트 (src/app/routes/route.ts)

```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'

const router = new ExpressRouter();

router.GET(async (req, res, injected, repo, db) => {
    return res.render('index', { 
        CONST_VERSION_NAME: `1.0.0-kusto`,
    });
});

router.NOTFOUND((req, res) => {
    res.status(404).send("Not found");
});

export default router.build();
```

### 2. 동적 라우트 예시 (폴더명 기반)

```typescript
// src/app/routes/users/[userId]/route.ts
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

// GET /users/:userId - 사용자 정보 조회
router.GET(async (req, res, injected, repo, db) => {
    const userId = req.params.userId; // 폴더명에서 자동 추출
    
    // req.kusto를 통한 리소스 접근
    const userRepo = req.kusto.getRepository('accountUser');
    const user = await userRepo.findById(userId);
    
    if (!user) {
        return res.status(404).json({ error: '사용자를 찾을 수 없습니다' });
    }
    
    return res.json(user);
});

export default router.build();
```

### 3. 중첩 동적 라우트 (src/app/routes/users/[userId]/posts/[postId]/route.ts)

```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

// GET /users/:userId/posts/:postId - 특정 사용자의 특정 게시물 조회
router.GET(async (req, res, injected, repo, db) => {
    const { userId, postId } = req.params; // 여러 파라미터 동시 접근
    
    // Kusto Manager를 통한 통합 리소스 접근
    const authModule = req.kusto.getModule('authJwtExport');
    const userRepo = req.kusto.getRepository('accountUser');
    const postRepo = req.kusto.getRepository('post');
    
    // 사용자 권한 확인
    const user = await userRepo.findById(userId);
    if (!user) {
        return res.status(404).json({ error: '사용자를 찾을 수 없습니다' });
    }
    
    // 게시물 조회
    const post = await postRepo.findByIdAndUser(postId, userId);
    
    return res.json(post);
});

export default router.build();
```

### 4. 인증 라우트

로그인과 토큰 검증, 라우트 보호 예제는 [인증 가이드](./15-authentication.md)에 있습니다.

## 주요 특징

### 1. 플루언트 API와 타입 안전성
- **메서드 체이닝**: 직관적이고 읽기 쉬운 코드 작성
- **TypeScript 완전 지원**: 컴파일 타임 타입 검증
- **자동 완성**: IDE에서 강력한 IntelliSense 지원

```typescript
// 플루언트 API 예시 — 각 WITH() 는 바로 뒤 라우트를 보호한다
router
    .WITH('authJwtRequired')
    .GET_VALIDATED(requestConfig, responseConfig, handler)
    .WITH('authJwtRequired')
    .POST_VALIDATED(postRequestConfig, postResponseConfig, postHandler);
```

### 2. 의존성 주입과 통합 리소스 접근
- **자동 의존성 주입**: 핸들러 함수에 필요한 서비스 자동 제공
- **req.kusto**: 모든 리소스에 대한 통합 접근점
- **다중 접근 방식**: injected, repo, db, req.kusto 모두 사용 가능

### 3. 자동 문서화와 검증
- **스키마 기반 검증**: 요청/응답 자동 검증
- **API 문서 생성**: 검증 스키마로부터 자동 문서화
- **런타임 안전성**: 잘못된 데이터 형식 자동 차단

### 4. 계층적 구조와 미들웨어
- **폴더 기반 라우팅**: 직관적인 URL 구조
- **계층적 미들웨어**: 상위 폴더의 미들웨어 자동 상속
- **선택적 적용**: 필요한 곳에만 미들웨어 적용

### 5. 유연한 파라미터 정의
- **폴더명 기반**: 시각적으로 명확한 URL 구조
- **코드 기반**: 복잡한 라우팅 로직 지원
- **와일드카드 지원**: 여러 세그먼트를 배열로 받기




**응답 스키마 설계:**
```typescript
// 일관된 응답 형식 사용
const standardResponseConfig = {
    200: {
        success: { type: 'boolean', required: true },
        data: { type: 'object', required: true },
        message: { type: 'string', required: false }
    },
    400: {
        success: { type: 'boolean', required: true, default: false },
        error: { type: 'string', required: true },
        details: { type: 'array', required: false }
    },
    401: {
        success: { type: 'boolean', required: true, default: false },
        error: { type: 'string', required: true }
    }
};
```

### 3. 리소스 접근 패턴

**기본 매개변수 사용 (권장):**
```typescript
router.GET(async (req, res, injected, repo, db) => {
    // 기본 제공되는 매개변수 사용
    const userRepo = repo.getRepository('accountUser');
    const authModule = injected.authJwtExport;
    const userClient = db.getClient('user');
    
    // req.kusto는 선택사항 (필요시에만 사용)
    const kustoManager = req.kusto; // 특별한 경우에만
});
```

### 4. 에러 처리 패턴

**일관된 에러 응답:**
```typescript
router.POST_VALIDATED(
    requestConfig,
    {
        200: {
            success: { type: 'boolean', required: true },
            data: { type: 'object', required: true }
        },
        404: {
            success: { type: 'boolean', required: true },
            error: { type: 'string', required: true },
            code: { type: 'string', required: true }
        }
    },
    async (req, res, injected, repo, db) => {
        try {
            const userRepo = repo.getRepository('accountUser');
            const user = await userRepo.findById(req.validatedData.body.userId);
            
            // 정의된 404 응답을 반드시 구현
            if (!user) {
                res.status(404);
                return {
                    success: false,
                    error: '사용자를 찾을 수 없습니다',
                    code: 'USER_NOT_FOUND'
                };
            }
            
            // 정의된 200 응답을 반드시 구현
            return {
                success: true,
                data: user
            };
            
        } catch (error) {
            // 예상치 못한 에러는 상위로 전파
            throw error;
        }
    }
);
```


## 주의사항과 제약사항

### 파일 구조 관련
1. **파일명 규칙**: `route.ts`와 `middleware.ts`만 자동 인식됩니다.
2. **export default**: 모든 라우트와 미들웨어 파일은 `export default`를 사용해야 합니다.
3. **폴더명 제약**: 동적 라우팅 폴더명은 `[paramName]`, `[^paramName]`, `..[^paramName]` 형식을 따라야 합니다.


### 실행 순서와 처리
4. **미들웨어 순서**: 미들웨어 배열 내의 순서가 실행 순서를 결정합니다.
5. **에러 처리**: 미들웨어에서 에러가 발생하면 반드시 `next(error)`를 호출해야 합니다.
6. **파라미터 충돌**: 같은 경로에서 동일한 파라미터 이름을 사용하지 않도록 주의합니다.


### 성능과 메모리
7. **메모리 누수**: 핸들러 함수에서 큰 객체를 반환할 때 메모리 사용량을 고려하세요.
8. **비동기 처리**: 모든 핸들러는 async/await 또는 Promise를 올바르게 처리해야 합니다.

### 보안 관련
9. **검증 우회**: `_VALIDATED` 메서드가 아닌 일반 메서드에서는 수동으로 입력값을 검증해야 합니다.
10. **권한 확인**: 민감한 작업은 반드시 적절한 인증/권한 미들웨어를 적용하세요.
11. **응답 스키마 준수**: `_VALIDATED` 메서드에서는 정의된 모든 상태 코드와 응답 형식을 반드시 구현해야 합니다.

## 개발 팁과 트러블슈팅





### 자주 발생하는 문제들

#### 1. _VALIDATED 메서드 응답 스키마 오류
```typescript
// ❌ 잘못된 예 - 정의되지 않은 상태코드 사용
router.POST_VALIDATED(
    requestConfig,
    {
        200: { success: { type: 'boolean', required: true } }
        // 404는 정의하지 않음
    },
    async (req, res) => {
        res.status(404); // 에러 발생!
        return { error: 'Not found' };
    }
);

// ✅ 올바른 예 - 모든 사용할 상태코드 정의
router.POST_VALIDATED(
    requestConfig,
    {
        200: { success: { type: 'boolean', required: true } },
        404: { error: { type: 'string', required: true } }
    },
    async (req, res) => {
        res.status(404);
        return { error: 'Not found' }; // 정상 작동
    }
);
```



#### 3. 미들웨어 순서 문제
```typescript
// ❌ 잘못된 순서 - 인증 후 CORS
router
    .WITH('authJwtRequired')       // 인증 먼저
    .WITH('corsHandler')           // CORS 나중에 - 문제 발생 가능
    .GET(handler);

// ✅ 올바른 순서 - CORS 후 인증
router
    .WITH('corsHandler')           // CORS 먼저
    .WITH('authJwtRequired')       // 인증 나중에
    .GET(handler);
```




---


## 전체 메소드

### 기본 메서드
> 라우터를 적용하는 기능입니다.
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
const router = new ExpressRouter();

...
...
...

// 모든 라우터는 코드의 마지막에 해당 메서드를 사용해서 export default 로 반환해야 합니다.
export default router.build();
```

- **`build`** - 라우터를 빌드하여 Express Router 객체를 반환합니다.
- **`setBasePath`** - 라우터의 기본 경로를 설정합니다.



### HTTP 메서드 (기본)
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
const router = new ExpressRouter();

// Express.js를 사용하는 방법과 거의 동일합니다.
// req(Request), res(Result) 는 express.js에서 제공하는 함수와 거의 완전 동일합니다.
// 반환 방법도 동일합니다.
// 경로는 폴더가 정합니다. 하위 경로가 필요하면 마지막 옵션 인자의 path 를 씁니다.
// https://expressjs.com/en/starter/hello-world.html 를 참고하세요
router
.GET(async (req, res, injected, repo, db) => {
    return res.render('index', { 
        CONST_VERSION_NAME: `1.0.0-kusto`,
    });
});
```

- **`GET`** - HTTP GET 메서드의 동작을 정의합니다.
- **`GET_SLUG`** - HTTP GET 메서드의 SLUG 동작을 정의합니다.
```typescript
router
.GET_SLUG(['slug1', 'slug2'], async (req, res, injected, repo, db) => {
    return res.render('index', { 
        CONST_VERSION_NAME: `1.0.0-kusto`,
    });
});
```

- **`POST`** - HTTP POST 메서드의 동작을 정의합니다.
- **`POST_SLUG`** - HTTP POST 메서드의 SLUG 동작을 정의합니다.
- **`PUT`** - HTTP PUT 메서드의 동작을 정의합니다.
- **`PUT_SLUG`** - HTTP PUT 메서드의 SLUG 동작을 정의합니다.
- **`DELETE`** - HTTP DELETE 메서드의 동작을 정의합니다.
- **`DELETE_SLUG`** - HTTP DELETE 메서드의 SLUG 동작을 정의합니다.
- **`PATCH`** - HTTP PATCH 메서드의 동작을 정의합니다.
- **`PATCH_SLUG`** - HTTP PATCH 메서드의 SLUG 동작을 정의합니다.
- **`HEAD`** - HTTP HEAD 메서드의 동작을 명시적으로 정의합니다(미등록 시 Express 가 GET 으로 응답). 같은 경로의 GET 보다 먼저 등록합니다.
- 동사 메서드와 `*_VALIDATED` 계열은 옵션 인자의 `path` 로 명시적 경로를 받습니다(`*_SLUG` 계열과 함께 쓰면 등록 시 에러).
- **`NOTFOUND`** - 지정된 라우터가 없을 때 동작을 정의합니다. 마운트 경로 아래의 모든 메서드·경로(마운트 루트 포함)를 `/{*notFound}` 로 잡습니다.

### 파일 업로드 메서드
> multer 라이브러리를 사용한 파일 업로드 대응 기능입니다.
> 모든 `*_FILE` 메서드는 multipart 파라미터를 UTF-8 로 디코드합니다(`defParamCharset: 'utf8'`) — `스크린샷.png` 같은 비 ASCII 파일명이 `req.file.originalname` 에 그대로 보존됩니다.
> https://github.com/expressjs/multer 를 참고하세요
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
import { memoryStorage } from 'multer'
const router = new ExpressRouter();


const storage = memoryStorage();
router.POST_FIELD_FILE(storage, [
    {name: 'attachment', maxCount: 1},
    {name: 'images', maxCount: 5}
],(req, res, injected, repo, db) => {
    
    // multer를 사용하여 파일 업로드 처리
    // req.files는 fieldname을 키로 하는 객체입니다.
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    
    // attachment 파일 (단일 파일)
    const attachmentFiles = files['attachment'];
    if (attachmentFiles && attachmentFiles.length > 0) {
        const attachment = attachmentFiles[0];
        console.log('첨부파일:', {
            originalname: attachment.originalname,
            mimetype: attachment.mimetype,
            size: attachment.size,
            buffer: attachment.buffer // 메모리에 저장된 파일 데이터
        });
    }
    
    // images 파일들 (복수 파일)
    const imageFiles = files['images'];
    if (imageFiles && imageFiles.length > 0) {
        console.log(`업로드된 이미지 개수: ${imageFiles.length}`);
        imageFiles.forEach((image, index) => {
            console.log(`이미지 ${index + 1}:`, {
                originalname: image.originalname,
                mimetype: image.mimetype,
                size: image.size,
                buffer: image.buffer // 메모리에 저장된 파일 데이터
            });
        });
    }
    
    // 응답 반환
    res.json({
        success: true,
        message: '파일 업로드 완료',
        uploadedFiles: {
            attachment: attachmentFiles?.length || 0,
            images: imageFiles?.length || 0
        }
    });
})

```

- **`POST_SINGLE_FILE`** - 단일 파일 업로드를 처리합니다.
- **`POST_ARRAY_FILE`** - 배열 형태의 다중 파일 업로드를 처리합니다.
- **`POST_FIELD_FILE`** - 필드별 파일 업로드를 처리합니다.
- **`POST_ANY_FILE`** - 모든 형태의 파일 업로드를 처리합니다.
- **`PUT_SINGLE_FILE`** - PUT 방식 단일 파일 업로드를 처리합니다.
- **`PUT_ARRAY_FILE`** - PUT 방식 배열 형태의 다중 파일 업로드를 처리합니다.
- **`PUT_FIELD_FILE`** - PUT 방식 필드별 파일 업로드를 처리합니다.
- **`PUT_ANY_FILE`** - PUT 방식 모든 형태의 파일 업로드를 처리합니다.

#### 업로드 한도(`limits`)와 오류 응답

모든 `*_FILE` 메서드의 마지막 옵션 인자에 multer `limits` 전체(`fileSize` · `files` · `fields` · `parts` …)를 줄 수 있습니다. 객체이면 등록 시점에 한 번, 함수 `(req) => limits` 이면 **요청마다** 해석합니다(요청별 한도 — 인증 등급이나 쿼리에 따른 크기 제한). 함수형은 요청마다 multer 인스턴스를 만들며, 저장소와 UTF-8 파일명 처리는 정적 형태와 같습니다. 레거시 `fileSize` 옵션은 유지되며 `limits.fileSize` 가 없을 때만 적용됩니다. 경로는 같은 옵션의 `path` 로 줍니다(기본 `/`).

지정하지 않은 한도의 기본값: `fields` 100, `parts` 1000, `multer.memoryStorage()` 의 `fileSize` 50MB. 그 밖의 저장소(디스크 등)는 `fileSize` 기본값이 없고, 지정하지 않으면 등록할 때 경고를 남깁니다.

```typescript
router.POST_ARRAY_FILE(storage, 'photos', handler, 5, {
    limits: (req) => ({ fileSize: req.user?.premium ? 50_000_000 : 5_000_000, files: 5 }),
});
router.POST_SINGLE_FILE(storage, 'avatar', handler, { limits: { fileSize: 1_000_000 } });
```

한도를 넘으면 핸들러 실행 전에 multer 오류가 전역 에러 핸들러로 가서 JSON:API 본문으로 응답합니다. `errors[0].code` 는 multer 코드입니다.

| multer 코드 | 상태 |
|-------------|------|
| `LIMIT_FILE_SIZE` | 413 |
| `LIMIT_PART_COUNT` · `LIMIT_FILE_COUNT` · `LIMIT_FIELD_KEY` · `LIMIT_FIELD_VALUE` · `LIMIT_FIELD_COUNT` · `LIMIT_FIELD_NESTING` · `LIMIT_UNEXPECTED_FILE` · `MISSING_FIELD_NAME` | 400 |

`detail` 은 프레임워크가 소유한 고정 표의 문장(`File too large`, `Too many files` 등)이며 운영에서도 그대로 노출됩니다. multer 오류는 `instanceof MulterError` 로만 판별하므로 `name`/`code` 만 흉내 낸 임의의 오류는 일반 경로(운영에서 마스킹)를 탑니다. `limits` 함수가 던지면 500 이고 핸들러는 실행되지 않습니다.

### 미들웨어 메서드
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
const router = new ExpressRouter();

// 미들웨어 체이닝 예시
router
    .MIDDLEWARE(customMiddleware)   // 이 뒤에 등록되는 파일 내 모든 라우트에 적용
    .WITH('corsHandler')            // ↓ 바로 다음 라우트(GET) 1건에만 적용
    .WITH('authJwtRequired')
    .GET(handler);
```

- **`USE`** - Express 기본 미들웨어를 등록합니다. 즉시 `router.use()` 되므로 그 뒤에 등록되는 라우트 전체에 적용됩니다(파일 전체 미들웨어의 자리).
- **`MIDDLEWARE`** - 커스텀(6-인자 프레임워크) 미들웨어 함수를 등록합니다. 적용 범위는 `USE` 와 같습니다.
- **`WITH`** - Injectable 미들웨어를 **바로 다음 라우트 등록 1건**에 붙입니다 (의존성 주입 지원). 첫 인자는 `injectable/` 에 등록된 미들웨어의 이름 문자열, 두 번째 인자는 옵션. arrow function 직접 전달은 지원하지 않음. 연속 `WITH()` 는 같은 라우트에 순서대로 붙고, `CRUD()`/확장 메서드 앞이면 생성 라우트 전체에 붙으며, 소비되지 않은 채 `build()` 하면 에러를 던집니다. 보호된 라우트 뒤에 무보호 라우트가 오면 `build()` 가 거부합니다(`new ExpressRouter({ withScope: 'route' })` 로 명시하면 허용).
- **`USE_HANDLER`** _(deprecated)_ — `HandlerFunction` 타입의 미들웨어를 등록한다. next 함수가 없어 다음으로 넘어가지 못하므로 일반적으로 사용하지 않는다. 대부분의 경우 `MIDDLEWARE` 또는 `USE` 를 사용한다.

### 프록시 및 정적 파일 메서드
> Node `http`/`https` 기반 자체 구현 리버스 프록시입니다(외부 의존성 없음).
> 지원 옵션(`ProxyOptions`): `target`(필수), `changeOrigin`, `pathRewrite`(객체/함수),
> `headers`, `secure`(TLS 검증), `timeout`, 훅 `onProxyReq`/`onProxyRes`/`onError`.
> 표준 `X-Forwarded-For/Proto/Host` 헤더를 자동 부가하며, 전역 body-parser 가 소비한
> 본문은 받은 바이트 그대로 전달합니다(미들웨어가 `req.body` 를 바꿨거나 JSON 에 중복 키가 있으면 `req.body` 를 재직렬화).
> 업스트림 실패 시 502/504(JSON:API)로 응답합니다.
> - `target` 은 오리진(`http://host:port`)만 받습니다. 경로·쿼리·자격증명이 있으면 등록 시 던집니다 — 경로는 `pathRewrite`, 인증은 `headers` 로 넣으세요.
> - `timeout` 의 기본값은 없습니다(무제한). 멈춘 업스트림을 504 로 끊으려면 반드시 지정하세요.
> - 점 세그먼트(`..`, `%2e%2e`, `%252e%252e`, `..;x`)가 든 경로는 400 으로 거절합니다.
> (WebSocket 업그레이드 프록시는 미지원.)
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
const router = new ExpressRouter();

// 프록시 설정 예시
router.MIDDLE_PROXY_ROUTE({
    target: 'http://localhost:3001',
    changeOrigin: true
});

// 고정 경로 아래만 프록시 — 업스트림은 /api 를 뺀 경로를 받는다 (GET /api/users → /users)
router.MIDDLE_PROXY_ROUTE({ target: 'http://localhost:3001', path: '/api', timeout: 10_000 });

// 업스트림도 접두사를 기대하면 pathRewrite 로 붙인다
router.MIDDLE_PROXY_ROUTE({
    target: 'http://localhost:3001',
    path: '/api',
    pathRewrite: { '^/': '/api/' },
});
```

- **`MIDDLE_PROXY_ROUTE`** - `path`(기본 루트) 아래 전체에 프록시를 설정합니다.
- **`MIDDLE_PROXY_ROUTE_SLUG`** - 슬러그 경로에 프록시를 설정합니다. 슬러그는 **경로 파라미터**입니다: `['api']` 는 `/api` 가 아니라 `/:api`(아무 한 세그먼트)입니다.

### 정적 HTTP 파일 제공 메서드
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
const router = new ExpressRouter();

// 정적 파일 서빙 예시
router.STATIC('./public');

// 고정 경로 아래에서만 제공 (나머지 옵션은 express.static 과 같다)
router.STATIC('./public', { path: '/assets', maxAge: '1d' });
```

- **`STATIC`** - `path`(기본 루트) 아래에서 정적 파일을 제공합니다. 프로젝트의 `public/` 은 코어가 이미 루트에서 제공하며, 그 캐시 기간은 [`publicOptions`](./01-core-architecture.md#public-폴더의-캐시-기간) 로 정합니다.
- **`STATIC_SLUG`** - 슬러그 경로에서 정적 파일을 제공합니다. 슬러그는 **경로 파라미터**입니다(`['assets']` → `/:assets`).

### 검증된 요청 메서드
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
const router = new ExpressRouter();

// 검증된 요청 예시
router.POST_VALIDATED(
    { body: { name: { type: 'string', required: true } } },
    { 200: { success: { type: 'boolean', required: true } } },
    handler
);
```

- **`GET_VALIDATED`** - 검증된 GET 요청을 처리합니다.
- **`GET_SLUG_VALIDATED`** - 검증된 GET 슬러그 요청을 처리합니다.
- **`POST_VALIDATED`** - 검증된 POST 요청을 처리합니다.
- **`POST_SLUG_VALIDATED`** - 검증된 POST 슬러그 요청을 처리합니다.
- **`PUT_VALIDATED`** - 검증된 PUT 요청을 처리합니다.
- **`DELETE_VALIDATED`** - 검증된 DELETE 요청을 처리합니다.
- **`PATCH_VALIDATED`** - 검증된 PATCH 요청을 처리합니다.
- **`*_SLUG_VALIDATED_EXACT`** - 경로 전체가 슬러그 수와 정확히 맞을 때만 처리합니다. 값은 슬러그 이름(`req.params.userId`)과 번호(`req.params[0]`) 둘 다로 읽을 수 있습니다.

### CRUD 메서드
```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter'
const router = new ExpressRouter();

// CRUD 자동 생성 예시
router.CRUD('user', 'user', {
    only: ['index', 'show'], // 필수: 여는 액션. 공개 데이터가 아니면 인증도 거세요
    serialize: { pick: ['name'] } // 필수: 응답에 나갈 필드
});
```

- **`CRUD`** - CRUD 엔드포인트를 자동으로 생성합니다. `only` 나 `except` 로 여는 액션을, `serialize` 로 내보낼 필드를 적어야 하고, 생성·수정을 열면 받을 속성(`allowedAttributes`)도 적어야 합니다([CRUD 라우터 가이드](./06-crud-router.md)).











---

## 📖 문서 네비게이션

**◀️ 이전**: [🏗️ 핵심 아키텍처](./01-core-architecture.md)  
**▶️ 다음**: [🗄️ 데이터베이스 관리](./03-database-management.md)