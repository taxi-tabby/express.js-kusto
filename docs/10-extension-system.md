# 🧩 확장 시스템 (Extension System)

> **코어를 건드리지 않고 프레임워크 기능을 확장**
> 별도 패키지로 배포되는 확장(extension)을 CoC 폴더의 파일 하나로 활성화하면, `ExpressRouter`에 새 메서드가 **타입까지** 들어옵니다. 사용하지 않으면 의존성·타입 모두 0입니다.

## 개요

확장 시스템은 `src/core`를 수정하지 않고 다음을 추가할 수 있게 합니다.

1. **ExpressRouter 메서드** — 예: `router.GET_REACT('pages/Home')`
2. **Core 라이프사이클 훅(`onInit`, `onShutdown`)** — 미들웨어·정적 라우트·서비스 등록, 끝나기 전의 정리
3. **빌드 훅(`onBuild`)** — 에셋 번들 등 빌드 참여

확장은 **별도 npm 패키지**로 배포되고, 소비 프로젝트의 `src/app/extensions/`에 둔 **얇은 활성화 파일** 하나로 켜집니다. 설치/활성화하지 않으면 의존성 트리·타입 그래프에 아무것도 추가되지 않습니다.

## 사용자: 확장 활성화

### 공개된 확장

| 패키지 | 추가되는 것 | Node |
|---|---|---|
| [`@expressjs-kusto/react`](https://github.com/taxi-tabby/express.js-kusto-ext-react) | `router.GET_REACT(...)` — React 페이지 (CSR·SSR) | 프레임워크와 같음 |
| [`@expressjs-kusto/socket`](https://github.com/taxi-tabby/express.js-kusto-ext-socket) | `router.WS(...)` — WebSocket 라우트, 방, 브로드캐스트 | 20 이상 |
| [`@expressjs-kusto/schedule`](https://github.com/taxi-tabby/express.js-kusto-ext-schedule) | `defineJob(...)` — cron·주기 작업, 겹침 방지, 종료할 때 실행 중인 작업 대기 | 20 이상 |
| [`@expressjs-kusto/queue`](https://github.com/taxi-tabby/express.js-kusto-ext-queue) | `defineTask(...)` — 백그라운드 작업 큐 (Python 의 Celery 방식, Redis·PostgreSQL), 재시도, 결과 조회, 작업 연결 | 20 이상 |
| [`@expressjs-kusto/rate-limit`](https://github.com/taxi-tabby/express.js-kusto-ext-rate-limit) | `router.RATE_LIMIT(...)` — 라우트별 요청 제한 (메모리·Redis) | 20 이상 |
| [`@expressjs-kusto/metrics`](https://github.com/taxi-tabby/express.js-kusto-ext-metrics) | `/metrics` — 라우트별 요청 수·지연·오류 (Prometheus) | 22, 24, 26 이상 |
| [`@expressjs-kusto/cloudwatch`](https://github.com/taxi-tabby/express.js-kusto-ext-cloudwatch) | 로그를 AWS CloudWatch Logs 로 전송 ([로그](./20-logging.md)) | 22 이상 |

설정 방법은 각 저장소의 README 에 있습니다.

> socket·schedule·queue 는 0.2.0 부터 [`onShutdown`](#종료-훅)으로 스스로 정리합니다. `src/index.ts` 가 `app.shutdown()` 을 부르면(0.7.0 부터 새 프로젝트의 기본) 몇 개를 함께 써도 확장마다 종료 코드를 더할 필요가 없습니다. 0.1.0 은 `onShutdown` 이 없어 [종료 함수](https://github.com/taxi-tabby/express.js-kusto-ext-queue#older-versions)가 따로 필요합니다.

### 활성화 파일

확장 패키지를 설치한 뒤, 활성화 파일을 하나 만듭니다.

```typescript
// src/app/extensions/react.ts
import { react, type ReactRouteOptions } from '@expressjs-kusto/react';

declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter {
        GET_REACT(component: string, options?: ReactRouteOptions): this;
    }
}

export default react({ /* options */ });
```

`declare module` 블록이 있어야 어느 `route.ts`에서나 새 메서드가 타입 검사를 통과하고 **IDE IntelliSense 에 노출**됩니다. `import` 만으로는 `TS2339` 오류가 납니다. 확장마다 필요한 선언은 다음과 같습니다.

- **react**: 위의 `declare module` 블록.
- **socket·rate-limit**: 블록 대신 파일 맨 위에 `/// <reference types="@expressjs-kusto/socket/augment" />` 처럼 한 줄만 써도 됩니다.
- **schedule·metrics·queue·cloudwatch**: 라우터 메서드를 추가하지 않으므로 필요 없습니다.

```typescript
// 어느 route.ts 든
const router = new ExpressRouter();
router.GET_REACT('pages/Home');   // 타입 인식 + 자동완성
export default router.build();
```

규칙:

- `src/app/extensions/*.ts` 만 로드됩니다(`index`, `AGENTS`, `*.d.ts` 는 제외).
- 파일명 순서로 로드되며, default export 는 유효한 `KustoExtension` 이어야 합니다(아니면 부팅이 명확한 에러로 중단).
- 폴더가 없거나 비어 있으면 아무 일도 일어나지 않습니다(no-op).

## 작성자: 확장 만들기

확장은 `KustoExtension` 객체를 만들어 주는 별도 패키지입니다.

> **확장 패키지는 코어를 실행 중에 import 하지 않습니다.** 운영 빌드에서 코어는 번들 안에, 확장은 번들 밖에 있으므로, 확장이 코어를 부르면 코어가 두 벌 실행되어 등록 정보와 DB 연결이 갈라집니다. 필요한 것은 `ctx` 로 받고, 코어에서는 `import type` 만 쓰세요. 프로젝트의 `src/app/extensions/` 에 직접 쓰는 확장은 `@core/index` 의 `defineExtension` 을 써도 됩니다.

```typescript
import type { KustoExtension } from '@expressjs-kusto/core';

export function react(options?: ReactExtensionOptions): KustoExtension {
  return {
    name: '@expressjs-kusto/react',
    version: '0.1.0',

    // 1) 새 ExpressRouter 메서드 (라우트 로드 전에 prototype 에 등록됨)
    routerMethods: {
      GET_REACT(ctx, component: string) {
        // ctx: RouterContext — router / basePath / wrapHandler / wrapMiddleware /
        //                      registerDocumentation / schemaRegistry / schemaAnalyzer
        ctx.router.get('/', ctx.wrapHandler(async (_req, res) => { /* render */ }));
        ctx.registerDocumentation('GET', '/', { summary: `React: ${component}` });
      },
    },

    // 2) Core init 훅 (Express 설정 후, 라우트 등록 전)
    onInit(ctx) {
      // ctx: { app, config, registerMiddleware, log }
      // 예: 클라이언트 번들 정적 서빙
      // ctx.registerMiddleware(express.static(...));
      // 로그를 외부로 보내려면 ctx.log.addOutput({ name, send }) — docs/20-logging.md
    },

    // 3) 종료 훅 (0.7.0 부터) — 실행 중인 일을 마친다. 아래 「종료 훅」
    async onShutdown({ graceMs, drained, log }) {
      // 예: await worker.finish(graceMs); await drained; await connection.close();
    },

    // 4) 빌드 훅 (`kusto extensions build`)
    onBuild(ctx) {
      // ctx: { rootDir, appDir, isProduction, log }
      // 예: TSX 번들
    },
  };
}
```

### IDE 타입 합류 (declaration merging)

새 메서드가 IDE 에 보이려면, `ExpressRouter` 인터페이스를 보강하는 선언이 필요합니다(런타임 구현은 `routerMethods` 가, 타입은 이 선언이 담당). 별도 `.d.ts` 로 배포해 활성화 파일이 `/// <reference types="..." />` 로 읽게 하거나, 사용자가 활성화 파일에 적을 블록을 README 에 안내하세요.

```typescript
// 확장 패키지가 배포하는 타입 보강 (예: `<패키지>/augment`)
import '<코어 안정 모듈 specifier>';
declare module '<코어 안정 모듈 specifier>' {
  interface ExpressRouter {
    GET_REACT(component: string, opts?: ReactRouteOptions): this;
  }
}
```

> `<코어 안정 모듈 specifier>` 는 `ExpressRouter` 가 선언된 모듈입니다. `@lib/http/routing/expressRouter` 를 쓰세요. 코어를 `src/core` 에 두든 npm 으로 설치하든 프로젝트의 별칭이 같은 이름을 가리킵니다. 이 specifier 는 공개 계약으로 고정되며, 변경 시 메이저로 취급합니다.

## 동작 방식 / 부팅 순서

`Core.initialize()` 는 다음 순서로 확장을 적용합니다.

```
DI 초기화
  → loadExtensions()        # src/app/extensions/* 발견, routerMethods 를 prototype 에 등록 (라우트보다 먼저)
  → setupExpress → setupCoreMiddleware
  → runExtensionInit()      # 각 확장의 onInit (미들웨어/정적/서비스) — 라우트보다 먼저
  → ... → loadRoutes()      # route.ts 가 GET_REACT 등 사용
  → ... → 전역 에러 핸들러(맨 마지막)
```

- `routerMethods` 등록이 라우트 로드보다 먼저라 `route.ts` 에서 안전하게 호출할 수 있습니다.
- `onInit` 도 라우트보다 먼저라 확장이 깐 미들웨어/정적이 라우트에 선행합니다.
- 발견은 런타임 파일 스캔이며 **코드젠이 필요 없습니다**.

## 종료 훅

`app.shutdown()` 이 모든 확장의 `onShutdown` 을 한 번씩 부릅니다. 확장끼리, 그리고 처리 중인 요청과 **동시에** 정리하므로 서로를 기다리지 않습니다. DB 는 모두 끝난 뒤에 끊깁니다.

- **`graceMs`:** 실행 중인 일을 기다릴 시간. 요청의 유예와 같습니다. 이보다 5초 넘게 끝나지 않는 훅은 경고를 남기고 두고 갑니다.
- **`drained`:** 처리 중인 요청이 모두 끝나면 풀리는 Promise. 요청이 쓰는 연결은 `await drained` 뒤에 닫으세요. 훅이 불린 때에도 요청은 아직 돌고 있을 수 있습니다.
- 훅이 실패하면 오류를 기록하고, 나머지 확장은 그대로 마칩니다. `onInit` 을 마치지 못한 확장은 부르지 않습니다.
- **확장은 신호 처리기를 달거나 `process.exit()` 를 부르지 마세요.** 다른 확장의 일이 잘립니다.
- `app.stop()` 과 `app.restart()` 는 이 훅을 부르지 않습니다.
- 0.6 이하의 코어는 이 훅을 모릅니다. 그 버전도 지원하는 확장은 직접 부를 `stop()` 도 함께 내보내세요.

## 빌드 훅

설치된 확장의 `onBuild` 를 실행합니다.

```bash
npx kusto extensions build            # 개발 빌드
npx kusto extensions build --production
```

확장의 `onBuild` 가 throw 하면 빌드는 **즉시 실패**하고 CLI 는 0이 아닌 코드로 종료합니다(fail-fast).

확장이 산출하는 빌드 에셋(예: 클라이언트 번들)은 관례적으로 프로젝트 루트의 **`.kusto/`** 디렉터리에 생성됩니다 — Next 의 `.next` 와 동일 성격의 **내부 생성 공용 디렉터리**로, 빌드 타임에만 만들어지고 버전 관리에서 제외됩니다(`.gitignore`). 런타임에는 있으면 정적 서빙 등에 쓰이고, 확장이 없으면 생성되지 않으며 그 상태로도 정상 동작합니다(예: 풀스택 React 확장의 클라이언트 번들은 `.kusto/react`).

## 핵심 타입

`@core/index` 에서 가져옵니다.

| 심볼 | 설명 |
|---|---|
| `defineExtension(ext)` | 확장 작성 헬퍼(타입 추론 보존) |
| `KustoExtension` | 확장 객체 형태(`name`, `routerMethods?`, `onInit?`, `onShutdown?`, `onBuild?`) |
| `RouterContext` | 라우터 메서드 impl 이 받는 안정 컨텍스트(= CRUD 가 쓰는 컨텍스트와 동일, SSOT) |
| `RouterMethodImpl` | `(ctx, ...args) => void` |
| `ExtensionInitContext` / `ExtensionShutdownContext` / `ExtensionBuildContext` | `onInit` / `onShutdown` / `onBuild` 가 받는 컨텍스트 |
| `extensionRegistry` | 로드된 확장 레지스트리(`runInit`/`runShutdown`/`runBuild`/`clear`) |

## 구현 위치 (코어)

`src/core/lib/extensions/` — `extensionTypes.ts`(계약 + `defineExtension`), `extensionRegistry.ts`(레지스트리), `loadExtensions.ts`(CoC 발견). 자세한 내용은 `src/core/lib/extensions/AGENTS.md`.

---

## 📖 문서 네비게이션

**◀️ 이전**: [📊 실시간 모니터(kusto monitor)](./09-dev-monitor.md)
