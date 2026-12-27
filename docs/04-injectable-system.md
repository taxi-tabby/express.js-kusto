# 04. Injectable System

Injectable 시스템은 Express.js 애플리케이션에서 의존성 주입을 통해 미들웨어와 서비스를 관리하는 시스템입니다. 이 시스템은 `app/routes`의 `route.ts` 파일에서 `WITH` 메서드를 통해 사용됩니다.

Injectable 폴더의 파일들은 camelCase로 자동 변환되어 타입으로 생성되며, IDE에서 자동 완성 힌트를 제공합니다. `npm run dev` 및 `npm run dev:serve` 실행 시 타입 생성 스크립트가 자동으로 실행되어 즉시 적용됩니다.

## 시스템 구조

Injectable 시스템은 세 가지 주요 파일 유형으로 구성됩니다:

### 1. `*.middleware.ts` - 미들웨어 구현체
- EXPRESS 미들웨어 함수들을 정의
- `WITH` 메서드에서 사용되는 실제 미들웨어 로직
- 팩토리 함수 패턴으로 구현

### 2. `*.middleware.interface.ts` - 미들웨어 파라미터 인터페이스
- `WITH` 메서드에 주입되는 파라미터의 타입 정의
- TypeScript 인터페이스로 구현

### 3. `*.module.ts` - Injectable 모듈
- 비즈니스 로직을 담은 서비스 클래스
- injectable 시스템에 로드되어 route 핸들러에서 `injected` 파라미터를 통해 접근

## 런타임 계약 (로더 동작)

DI 로더(`@lib/data/di/dependencyInjector`)는 세 유형을 서로 다르게 처리하므로 `export` 형태를 정확히 맞춰야 합니다:

| 파일 | `export` | 로더 동작 |
|---|---|---|
| `*.module.ts` | `export default class` | 부팅 시 `new ModuleClass()` (**인자 없이**, 싱글턴) |
| `*.middleware.ts` | `export default () => instance` | 부팅 시 팩토리를 **무인자로 1회 호출**하고 그 **반환값**(`instance`)을 저장 |
| `*.middleware.interface.ts` | **named `export interface`** (default 아님) | 런타임 미로드 — codegen 전용(타입만) |

- **module**: `new`가 인자를 주지 않으므로 생성자에 **필수 인자를 두지 마세요**. 다른 모듈이나 DB 는 [`kustoManager`](#모듈-안에서-다른-모듈-리포지터리-db-쓰기)로 가져옵니다.
- **middleware**: 팩토리는 `() => instance` 형태이며 **이중 커링(`() => () => …`) 금지**. `instance`는 ① 명명 미들웨어 객체 `{ name: (req,res,next)=>… }`, ② 단일 미들웨어, ③ 미들웨어 배열 중 하나입니다. 파라미터는 팩토리가 아니라 `WITH(name, params)`가 **요청마다** `req.with.<인터페이스 식별자>`로 주입합니다.
- **interface**: 짝이 되는 `*.middleware.ts`와 **같은 폴더**에 둬야 `WITH(name, params)` 타입체크 + `req.with` 주입이 연결됩니다. 세 유형 중 이 파일만 `export default`를 쓰지 않습니다.
- **module 의 이름 있는 export**: 기본 클래스 옆에 함수나 타입을 함께 내보내도 됩니다. 등록되는 것은 `default` 뿐이고, 나머지는 `import { authorizeOrder } from '@app/injectable/...'` 로 씁니다.
- 6-인자 주입형 핸들러를 미들웨어로 쓸 땐 `injectedMiddleware(fn)`(`@lib/http/routing/middlewareHelpers`)로 브랜딩하세요(아니면 `fn.length >= 6` 휴리스틱에 의존).

## 구현 예시

> 로그인과 토큰 검증 예제는 [인증 가이드](./15-authentication.md)에 있습니다. 여기서는 파일 형식만 다룹니다.

### 1. Middleware Interface (`*.middleware.interface.ts`)

```typescript
// audit/option.middleware.interface.ts
export interface AuditOptionMiddlewareParams {
    /** 기록에 남길 동작 이름 */
    action: string;
}
```

### 2. Middleware Implementation (`*.middleware.ts`)

> **요청별 값은 핸들러 안에 두세요.** `export default () => { ... }` 팩토리는 한 번만 실행되고, 그 안의 변수는 **모든 요청이 공유**합니다. 사용자나 토큰을 팩토리 변수에 넣으면 동시에 들어온 다른 요청이 그 값을 읽습니다. 다음 미들웨어로 넘길 값은 `res.locals` 에 넣습니다. 팩토리에는 상태 없는 객체만 둡니다.

```typescript
// audit/log.middleware.ts
import type { NextFunction, Request, Response } from 'express';

export default () => (req: Request, res: Response, next: NextFunction) => {
    // WITH() 가 넘긴 값은 팩토리가 아니라 요청에서 읽는다
    const action = req.with.auditOption?.action ?? 'unknown';
    res.on('finish', () => {
        req.kusto.injectable.auditWriter.write(action, res.statusCode);
    });
    next();
};
```

### 3. Module Implementation (`*.module.ts`)

```typescript
// audit/writer.module.ts
import { log } from '@ext/winston';

export default class AuditWriter {
    public write(action: string, status: number): void {
        log.Info(`audit ${action}`, { status });
    }
}
```

## Route에서의 사용법

```typescript
// app/routes/reports/route.ts
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router
    .WITH('authJwtRequired') // 인증 가이드의 미들웨어
    .WITH('auditLog', { action: 'report.create' })
    .POST(async (req, res, injected) => {
        injected.auditWriter.write('report.queued', 202);
        res.status(202).end();
    });

export default router.build();
```

### `WITH()` 의 적용 범위 (라우트 단위)

`WITH()` 는 **바로 다음에 등록되는 라우트 1건**에만 미들웨어를 붙입니다(0.2.9 의 깨지는 변경 — 이전에는 파일 전체에 걸렸습니다). 위 예시의 두 `WITH()` 는 `POST` 하나에 걸립니다.

- 연속한 `WITH()` 는 순서대로 같은 다음 라우트에 붙습니다.
- 여러 라우트를 보호하려면 각 라우트 앞에 `WITH()` 를 다시 씁니다.
- `CRUD()` 나 확장 메서드(예: `GET_REACT`) 앞의 `WITH()` 는 그 호출이 생성하는 라우트 전체에 붙습니다.
- 소비되지 않은 `WITH()` 가 남은 채 `build()` 하면 `[kusto] WITH() ...` 에러가 납니다.
- `WITH()` 로 보호된 라우트 **뒤에** `WITH()` 없는 라우트가 등록되면 `build()` 가 그 라우트를 나열하며 에러를 던집니다(fail closed — 0.2.8 의 파일 전체 의미론으로 쓰인 파일이 업데이트 후 조용히 열리지 않게). 라우트 단위가 의도라면 `new ExpressRouter({ withScope: 'route' })` 로 명시합니다.
- **파일/폴더 전체**에 걸고 싶다면 `WITH()` 대신 폴더의 `middleware.ts` 또는 파일 맨 앞의 `USE()`/`MIDDLEWARE()` 를 씁니다(자세한 내용은 [라우팅 시스템](./02-routing-system.md) 의 "파일 전체에 미들웨어 걸기").

```typescript
router
    .GET(publicHandler, { path: '/public' }) // WITH() 없음 → 인증 미적용 (보호 라우트보다 앞이라 허용)
    .WITH('authJwtRequired')
    .GET(listHandler)            // 인증 적용
    .WITH('authJwtRequired')
    .POST(createHandler);        // 인증 적용

// 보호 라우트 뒤에 공개 라우트를 두려면 의도를 명시한다
const scoped = new ExpressRouter({ withScope: 'route' });
scoped.WITH('authJwtRequired').POST(createHandler).GET(publicHandler, { path: '/public' });
```

### Injectable 모듈 접근 방법

Route 핸들러에서 injectable 모듈은 `injected` 파라미터를 통해 접근할 수 있습니다:

```typescript
async (req, res, injected, repo, db) => {    
    const module = injected.exampleModule;  // 모듈명으로 접근
    // 모듈의 메서드 사용
    const result = await module.someMethod();
}    
```

### 모듈 안에서 다른 모듈, 리포지터리, DB 쓰기

핸들러 밖에는 `injected` 가 없으므로 `kustoManager` 를 import 합니다.

```typescript
// order/service.module.ts
import { kustoManager } from '@lib/data/di/kustoManager';

export default class OrderService {
    private readonly orders = kustoManager.getRepository('order');

    private get mail() {
        return kustoManager.injectable.mailSender;
    }

    public async confirm(id: string, email: string): Promise<void> {
        await this.orders.markConfirmed(id);
        await this.mail.send(email);
    }
}
```

- **다른 모듈**: `kustoManager.injectable.x` 는 메서드나 getter 안에서 읽습니다. 생성자와 필드 초기값에서는 모듈을 아직 싣는 중이라 오류가 나고 부팅이 멈춥니다.
- **리포지터리와 DB**: `kustoManager.getRepository('name')` 과 `kustoManager.db.getWrap('name')` 은 모듈보다 먼저 준비되므로 생성자에서도 됩니다. 단, `getWrap` 은 그 DB 의 접속 주소가 없거나 클라이언트를 생성하지 않았으면 오류를 냅니다. 생성자에서 불렀다면 부팅이 멈춥니다.
- **서로 부르는 두 모듈**: 메서드에 반환 타입을 적으세요. 없으면 TypeScript 가 타입을 추론하지 못해 `TS7023` 오류가 날 수 있습니다.

## 주요 특징

1. **의존성 주입**: `WITH` 메서드를 통해 (바로 다음 라우트에) 미들웨어와 파라미터 주입
2. **타입 안전성**: TypeScript 인터페이스를 통한 타입 체크
3. **모듈화**: 각 기능별로 분리된 모듈 구조
4. **재사용성**: 여러 라우트에서 동일한 미들웨어 재사용 가능
5. **확장성**: 새로운 미들웨어와 모듈을 쉽게 추가 가능

## 네이밍 규칙

#### 모듈
- **Module**: `{기능명}.module.ts` 또는 `export.module.ts`


#### 미들웨어
- **Middleware**: `{기능명}.middleware.ts`
- **Middleware Interface**: `{파라미터명}.middleware.interface.ts`  


## 파일 위치

```
src/app/injectable/
├── auth/
│   ├── password.module.ts               → injected.authPassword
│   └── jwt/
│       ├── export.module.ts             → injected.authJwtExport
│       └── required.middleware.ts       → WITH('authJwtRequired')
└── audit/
    ├── option.middleware.interface.ts   → req.with.auditOption
    ├── log.middleware.ts                → WITH('auditLog', { action })
    └── writer.module.ts                 → injected.auditWriter
```

## 타입 생성 및 자동 완성

### 자동 타입 생성
Injectable 폴더의 파일명은 자동으로 camelCase로 변환되어 TypeScript 타입으로 생성됩니다:

- `auth/jwt/export.module.ts` → `authJwtExport`
- `auth/jwt/required.middleware.ts` → `authJwtRequired`
- `audit/log.middleware.ts` → `auditLog`

### 개발 환경 자동 적용
```bash
# 개발 서버 실행 시 자동으로 타입 생성
npm run dev        # 개발 서버 실행 (kusto dev)
npm run dev:serve  # 빌드한 dist/server.js 실행 (kusto dev --serve)
```

파일이 바뀌면 서버가 다시 시작하면서 타입 생성 스크립트가 자동으로 실행되어 IDE에서 즉시 자동 완성 힌트를 사용할 수 있습니다.

### IDE 자동 완성 예시
```typescript
// WITH 메서드에서 자동 완성 (각 WITH 는 바로 뒤 라우트에 붙는다)
router.WITH('authJwtRequired').GET(handler)  // IDE가 자동 완성 제안
router.WITH('auditLog', { action: 'report.create' }).POST(handler)

// injected 파라미터에서 자동 완성
async (req, res, injected, repo, db) => {
    const jwt = injected.authJwtExport;  // IDE가 타입 힌트 제공
}
```

---

## 📖 문서 네비게이션

**◀️ 이전**: [🗄️ 데이터베이스 관리](./03-database-management.md)  
**▶️ 다음**: [🗂️ 리포지터리 패턴](./05-repository-pattern.md)
