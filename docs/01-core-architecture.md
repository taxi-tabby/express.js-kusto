# 🏗️ 핵심 아키텍처

> **Express.js-Kusto 프레임워크의 기본 구조**  
> Application 클래스와 Core 시스템의 역할과 동작 방식을 이해합니다.

## 📋 목차

- [설계 철학](#설계-철학)
- [기본 사용법](#기본-사용법)
- [프로젝트 구조와 관례](#프로젝트-구조와-관례)
- [서버 시작 시 자동 실행](#서버-시작-시-자동-실행)
- [핵심 특징](#핵심-특징)

## 설계 철학

### Convention over Configuration (관례 우선 설정)

프레임워크는 **설정보다는 관례**를 따릅니다. 복잡한 설정 파일 없이도 정해진 폴더 구조만 따르면 자동으로 동작합니다.

#### 관례 적용 수준

| 영역 | 수준 | 설명 |
|------|------|------|
| **라우팅** | 완전 자동 | 폴더 구조 = URL 경로. `route.ts`/`middleware.ts` 배치만으로 동작 |
| **DB 발견** | 완전 자동 | `src/app/db/` 하위에 `schema.prisma` 폴더 존재만으로 자동 등록. Provider(pg/mysql/sqlite) 자동 감지. 어댑터 패키지는 직접 설치: `@prisma/adapter-pg`, `@prisma/adapter-mariadb`(mysql), `@prisma/adapter-better-sqlite3` |
| **Repository** | 관례 + Codegen | `*.repository.ts` 네이밍 → 키 자동 매핑. 단, 파일 추가/변경 시 `npm run generate` 실행 필요 |
| **Injectable/DI** | 관례 + Codegen | 폴더 경로 → camelCase 키 자동 매핑. 단, 파일 추가/변경 시 `npm run generate` 실행 필요 |
| **DB URL** | 명시적 설정 | `schema.prisma`에 `env("변수명")` 지정 또는 `{FOLDER}__KUSTO_RDB_URL` 컨벤션. [상세](./03-database-management.md) |
| **Views** | 부분 자동 | 경로는 basePath에서 파생. 엔진은 `ejs` 기본값 |

> **Codegen 주의사항**: `npm run dev`는 시작 시 자동으로 `npm run generate`를 실행합니다. 하지만 서버 실행 중 파일을 추가하면 서버를 재시작하거나 수동으로 `npm run generate`를 실행해야 합니다.
>
> 생성 결과는 `.kusto/generated/` 에 있고 git 에 커밋하지 않습니다. 소스로 서버를 켤 때마다 자동으로 갱신됩니다. 새 템플릿은 `npm install` 뒤와 `npm run typecheck` 앞에도 갱신하며, 업데이트한 프로젝트는 [전환 안내](./16-migration-core-register.md)의 스크립트를 추가해야 합니다. 편집기에서 `injected.*` 같은 자동완성이 나오지 않으면 `npm run generate` 를 실행하고, `tsconfig.json` 의 `include` 에 `.kusto/generated/**/*.ts` 가 있는지 확인하세요(점으로 시작하는 폴더는 `**/*.ts` 에 포함되지 않습니다).
>
> 서버 밖에서 코어를 쓰는 스크립트는 별칭을 등록한 뒤 코어보다 먼저 `.kusto/generated` 를 import 해야 합니다. 등록하지 않고 모듈이나 저장소를 실으면 오류가 납니다.

### 자동화 우선

개발자가 반복적으로 해야 하는 작업들을 프레임워크가 자동으로 처리합니다:
- 라우트 파일 자동 탐색 및 등록
- 타입 정의 자동 생성
- 데이터베이스 연결 자동 관리

## 기본 사용법

### 프로젝트 시작하기

1. **프로젝트 클론 및 설치**:
```bash
git clone <repository-url>
cd express.js-kusto
npm install
```

2. **환경 설정**:
```bash
cp .env.template .env
# .env 파일을 열어서 필요한 설정 입력
```

3. **개발 서버 실행**:
```bash
npm run dev
```

4. **브라우저에서 확인**:
- http://localhost:3000 접속

## 프로젝트 구조와 관례

### 폴더 구조

```
src/
├── core/                    # 프레임워크 핵심 (건드리지 않음)
│   ├── Application.ts       # 앱 시작점
│   ├── Core.ts             # 내부 시스템
│   ├── lib/                # 핵심 기능들
│   └ ...                   
└── app/                    # 개발자가 작업하는 영역
    ├── routes/             # API 서비스 엔드포인트 (.ts 파일)
    ├── views/              # HTML 템플릿 (.ejs 파일)
    ├── db/                 # 데이터베이스 스키마
    ├── repos/              # 리포지터리
    └── injectable/         # 의존성 묶음

```

### 핵심 관례들

#### 1. 라우트 파일 관례

`app/routes/` 폴더에 다음 파일들을 만들 수 있습니다:

```
app/routes/
├── route.ts              # 루트 경로 (/)
├── middleware.ts         # 루트 미들웨어
└── authorities/
    └── signin/
        └── route.ts      # /authorities/signin 경로
```

- **폴더 구조** = **URL 경로**: 폴더명이 그대로 URL이 됩니다
- **route.ts**: 실제 API 엔드포인트 정의
- **middleware.ts**: 해당 경로의 미들웨어 정의

*자세한 라우팅 방법은 [라우팅 시스템 문서](./02-routing-system.md)에서 설명합니다.*

#### 2. 데이터베이스 관례

`app/db/` 폴더에 각 데이터베이스별로 폴더를 만듭니다:

```
app/db/
├── user/                 # 사용자 데이터베이스
│   ├── schema.prisma     # Prisma 스키마 (모델 정의)
│   └── client/           # 자동 생성된 클라이언트
└── temporary/            # 임시 데이터베이스
    ├── schema.prisma
    └── client/
```

**데이터베이스 구성**: 
- **각 폴더 = 하나의 데이터베이스**: 폴더명이 데이터베이스 식별자가 됩니다
- **schema.prisma**: 데이터 모델(테이블 구조)만 정의합니다
- **client/**: Prisma가 자동 생성한 타입 안전한 클라이언트입니다
- **비즈니스 로직 분리**: 실제 데이터 조작 로직은 Repository에서 담당합니다

#### 3. 템플릿 관례

`app/views/` 폴더의 `.ejs` 파일을 `res.render('이름', 데이터)` 로 그립니다. 엔진은 코어에 들어 있어 `ejs` 를 설치하지 않습니다. 문법과 옵션은 [EJS 7](https://ejs.co) 과 같고, 엔진 옵션은 `app.set('view options', { ... })` 로 줍니다.

#### 4. Injectable 관례

`app/injectable/` 폴더에는 의존성 주입을 위한 모듈들을 구성합니다:

```
app/injectable/
├── auth/                 # 인증 관련 모듈
│   ├── jwt/             # JWT 토큰 처리
│   ├── csrf/            # CSRF 보호
│   └── rateLimiter/     # 요청 제한
└── ...                  # 기타 모듈들
```

Injectable에서는 라우터에서 사용할 외부 의존성 코드나 미들웨어, 미들웨어에서 사용할 각 파라미터 정의를 모듈 형식으로 구성할 수 있습니다.
이는 모두 폴더 및 파일 명칭을 기반으로 한 camelCase 형식으로 키워드가 생성되며, `route.ts`에서 직접 사용할 수 있습니다.
import 구문 없이도 폴더 구조가 자동으로 키워드로 변환되어 접근 가능하며, **타입이 완전히 지원되어 에디터에서 간편히 호출할 수 있습니다**.

#### 5. Repository 관례

`app/repos/` 폴더에는 데이터 액세스 레이어를 구성합니다:

```
app/repos/
├── account/             # 계정 관련 리포지터리
│   ├── user.repository.ts
│   ├── user.types.ts
│   └── types.ts
└── ...                  # 기타 도메인별 리포지터리
```

**DB와 Repository 관계**:
- **1:1 관계**: 하나의 DB에 하나의 Repository (예: `user` DB → `account/user.repository.ts`)
- **1:n 관계**: 하나의 DB에 여러 Repository (예: `user` DB → `account/user.repository.ts`, `profile/user.repository.ts`)
- **역할 분리**: 
  - **DB 폴더**: 데이터 구조(스키마)와 클라이언트만 관리
  - **Repository**: 실제 비즈니스 로직과 데이터 조작 처리

각 리포지터리는 특정 도메인의 데이터 조작을 담당하며, 비즈니스 로직과 데이터베이스 액세스를 분리합니다.
폴더 구조나 파일명에 따라 camelCase로 키워드가 자동 생성되며, routes 폴더의 라우터에서 import 없이 직접 호출하여 사용할 수 있습니다.
**타입이 완전히 지원되어 에디터에서 간편히 호출할 수 있습니다**.

## 서버 시작 시 자동 실행

`npm run dev`를 실행하면 다음이 자동으로 일어납니다:

1. **환경 설정 확인**: `.env` 파일 로드. 우선순위는 실제 환경변수 > `.env.dev`/`.env.prod` > `.env`. 로거보다 먼저 읽으므로 `LOG_LEVEL`, `LOG_DIR` 도 이 파일에 적을 수 있음
2. **데이터베이스 연결**: `app/db/` 폴더의 Prisma 클라이언트 자동 초기화
3. **리포지터리 로드**: `app/repos/` 폴더의 리포지터리 자동 등록
4. **의존성 주입**: `app/injectable/` 폴더의 모듈/미들웨어 로드
5. **Express 미들웨어 구성**: Core 필수 미들웨어(`req.kusto` 주입 · clientIp)를 먼저 등록한 뒤, app 의 정책 스택(`middleware.ts` 또는 `defaultGlobalMiddleware()` 기본: helmet/CORS/cookie/body/요청 로깅)을 적용
6. **Health check 등록**: `/healthz` readiness 엔드포인트를 글로벌 라우트보다 먼저 등록
7. **라우트 탐색 및 등록**: `app/routes/` 폴더 구조에 따라 URL 경로 자동 생성. 이후 전역 JSON:API 에러 핸들러를 **맨 마지막**에 마운트(모든 라우트/미들웨어 에러 포착)
8. **서버 실행**: 지정된 포트에서 HTTP 서버 시작

`npm run dev` 는 `kusto dev` 를 실행합니다. `src` 의 `ts`·`js`·`json`·`env`·`prisma` 파일이나 루트의 `.env*` 파일이 바뀌면 1초 뒤에 Prisma 클라이언트와 타입을 다시 만들고 서버를 다시 켭니다. 테스트 파일(`*.test.ts`, `*.spec.ts`)과 생성된 Prisma 클라이언트는 보지 않습니다. 서버가 오류로 끝나면 다음 변경을 기다립니다. `rs` 를 입력하면 바로 다시 켜고, Ctrl+C 로 끝냅니다. `NODE_ENV` 는 언제나 `development` 입니다. `kusto dev --serve`(`npm run dev:serve`)는 소스 대신 빌드해 둔 `dist/server.js` 를 켭니다.



> **미들웨어 소유 계층**: `req.kusto` 주입 · 클라이언트 IP 해석 · 전역 에러 핸들러 같은 **프레임워크 필수** 미들웨어는 Core 가 직접 소유·등록하므로 `src/app` 에 두지 않습니다(프레임워크 업데이트로 함께 갱신). 보안/파싱/로깅 **정책 스택**만 `src/app/routes/middleware.ts`(생략 시 `defaultGlobalMiddleware()` 기본)에서 조정합니다. 실효 요청 순서와 옵션은 [라우팅 시스템 문서](./02-routing-system.md)를 참고하세요.

> **부팅 정책(P0-1)**: DB(Prisma) 연결 실패는 **non-fatal** 입니다. 서버리스 lazy-reconnect 전제로 서버는 *degraded* 상태로 부팅을 계속합니다. 반면 **RepositoryManager / DependencyInjector 초기화의 top-level 실패는 fail-fast** 로 처리되어 부팅이 중단되고 서버가 listen 하지 않습니다.
>
> **라우트 모듈 실패도 부팅 실패입니다(0.2.9).** `route.ts` 나 라우트 폴더의 `middleware.ts`(루트 정책 `middleware.ts` 포함)가 싣는 중에 던지거나, Express 5 가 폴더에서 만든 경로를 거부하면, 로더는 나머지를 끝까지 싣고 실패한 파일을 모두 모아 `BootFailure`(stage `'route'`)로 던집니다 — 진입점은 `BOOT REFUSED` 와 파일 목록을 찍고 `exit(1)` 합니다. 빌드(webpack) 모드에서 라우트 맵 import 가 실패해도(모듈 하나의 최상위 throw 가 맵 전체를 실패시킨다) 빈 맵으로 이어 가지 않고 같은 방식으로 멈춥니다. 전에는 깨진 파일의 라우트만 조용히 404 가 되거나(빌드 모드는 **모든** 라우트), 가드 `middleware.ts` 실패는 가드 없이 열렸고, `/healthz` 는 200 이었습니다. 흔한 원인: Express 4 경로 문법(`'/:id?'`, `'*'`, `'(re)'`), 소비되지 않았거나 보호 없는 라우트가 뒤따르는 `WITH()`(build() 가 던짐).
>
> **`GET /healthz`**: readiness 엔드포인트. 정상이면 `200 { status: "ok", ready: true }`, DB 미연결 등으로 degraded 면 `503 { status: "degraded", ready: false }` 를 반환합니다. readiness 는 **생성된(generated) DB** 만 집계하며(미생성 폴더는 제외), 설정된 생성 DB 가 0개면 healthy 로 간주합니다. 부팅 때의 결과가 아니라 **지금 상태**입니다: 요청이 오면 DB 마다 `SELECT 1` 을 보내고(3초 한도), 결과를 5초 동안 재사용합니다. 실행 중에 DB 가 죽으면 503, 돌아오면 200 이 됩니다. DB 에 닿지 못할 때도 재시작시키면 안 되는 플랫폼에서는 `/healthz` 를 liveness 가 아니라 readiness 프로브로 쓰세요. (`Core.setupHealthCheck`/`getReadiness`, `Application.getHealthStatus`)

### 처리하지 않은 예외와 종료 코드

로거는 처리하지 않은 예외와 Promise 거부를 기록하고 **프로세스를 계속 돌립니다**. 서버가 요청 하나의 실수로 죽지 않게 하기 위해서입니다. 대신 `process.exitCode` 를 1 로 남깁니다. 그래서 `@core` 나 `@ext/winston` 을 쓰는 일회성 작업(job, seed)이 실패하면 종료 코드가 1 이 되어 CI 와 cron 이 실패를 알 수 있습니다. 한 번이라도 그런 예외가 있었던 서버도 스스로 끝날 때 1 로 끝납니다. `process.exit(0)` 을 직접 부르면 그 값이 이깁니다.

### 번들 배포 (`dist/`)

번들은 DB 폴더(`dist/src/app/db`), 뷰(`dist/views`), 정적 파일(`dist/public`)을 **`server.js` 의 위치**에서 찾습니다. 작업 디렉터리가 어디든 되므로 `dist/` 만 배포해도 됩니다. DB 폴더가 없으면 `Database folder not found` 경고를 남기고 DB 없이 부팅합니다. `.env` 파일은 작업 디렉터리에서 읽습니다.

### `public` 폴더의 캐시 기간

`public/` 의 파일은 앱의 미들웨어보다 먼저 답하므로, 전역 미들웨어에서 헤더를 바꿔도 닿지 않습니다. 기본은 `Cache-Control: public, max-age=0` 입니다. 바꾸려면 `src/index.ts` 에서 `publicOptions` 를 넘깁니다. `express.static` 의 옵션과 같습니다.

```typescript
const app = new Application({
    // ...기존 설정
    publicOptions: {
        setHeaders: (res, filePath) => {
            // 내용이 바뀌면 이름도 바뀌는 파일만 오래 저장하게 한다
            if (filePath.endsWith('.woff2')) {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
        },
    },
});
```

- 모든 파일에 같은 기간을 주려면 `publicOptions: { maxAge: '1h' }` 로 적습니다. `setHeaders` 에서 정한 `Cache-Control` 이 `maxAge` 보다 우선합니다.
- `filePath` 는 디스크의 절대 경로입니다. Windows 에서는 구분자가 `\` 입니다.
- `immutable` 이나 긴 `maxAge` 를 준 파일은 이름을 그대로 두고 내용만 바꾸면, 이미 받은 브라우저가 새 내용을 받지 않습니다.

### 서버 수명: keep-alive 와 종료 드레인

**keep-alive 기본값 (프록시 뒤).** Node 의 기본 `keepAliveTimeout`(5초)은 리버스 프록시/로드밸런서 뒤에서 틀린 값입니다. 프록시는 앱으로의 연결을 풀링해 재사용하는데, 앱이 먼저 유휴 연결을 닫으면 프록시가 이미 닫힌 소켓에 요청을 써 클라이언트가 전송 계층 오류(재시도되지 않는 POST 실패)를 겪습니다. 그래서 Core 는 `server.keepAliveTimeout = 65000`, `server.headersTimeout = keepAliveTimeout + 5000` 을 기본으로 설정합니다(일반적인 60초 프록시 idle 보다 길게 — 연결을 닫는 쪽이 항상 프록시가 되도록).

| 환경변수 | 기본값 | 설명 |
|---|---|---|
| `KEEP_ALIVE_TIMEOUT_MS` | `65000` | 프록시 idle timeout 보다 길게 |
| `HEADERS_TIMEOUT_MS` | keepAlive + `5000` | 반드시 keepAlive 보다 커야 함. keepAlive 가 `0`(제한 없음)이면 `70000` |
| `SHUTDOWN_DRAIN_MS` | `25000` | 종료할 때 요청과 확장의 일을 기다리는 유예. 0 이상의 정수가 아니면 기본값 |

**재시작.** `Application.restart()` / `Core.restart()`, 그리고 `stop()` 뒤의 `start()` 는 DB 연결을 다시 만듭니다. 라우트, repository, 모듈은 다시 싣지 않습니다.

**종료 드레인.** `Application.drain(graceMs?)` / `Core.drain(graceMs?)` 는 새 연결을 받지 않고 진행 중 응답이 끝나기를 유예까지 기다립니다. 모두 끝나면 `true`, 유예를 넘겨 남은 연결을 끊었으면 `false` 로 풀립니다(두 번 불러도 같은 Promise). 풀리는 시점에는 마지막 응답의 `res.on('close')` 리스너가 이미 돌았으므로, 그 안에서 일하는 코드(예: 응답 바이트 계량)의 결과를 호출자가 안전하게 밀어 낼 수 있습니다. 드레인 중 도착한 요청의 응답은 `Connection: close` 를 달아 풀링 프록시 앞에서도 수렴합니다. `stop()` 과 달리 **DB 연결을 건드리지 않습니다**. 유예는 플랫폼의 SIGTERM→SIGKILL 창보다 짧게 두세요.

**종료.** `Application.shutdown(graceMs?)` 이 프로세스를 끝내기 전의 정리를 한 번에 합니다. 0.7.0 부터 새 프로젝트의 `src/index.ts` 는 SIGTERM 과 SIGINT 를 받으면 이것을 부르고 프로세스를 끝냅니다.

1. 새 연결을 받지 않습니다.
2. 처리 중인 요청(`drain()`)과 확장의 [`onShutdown`](./10-extension-system.md#종료-훅)을 **함께** 유예까지 기다립니다. 이때 DB 는 연결돼 있습니다.
3. DB 를 끊고(최대 3초), 남은 로그를 보냅니다(최대 5초).

```typescript
// src/index.ts
async function shutdown(): Promise<void> {
    let exitCode = 0;
    try {
        await app.shutdown();
        // DB 가 필요 없는 정리는 여기에
    } catch (error) {
        exitCode = 1;
        log.Error('Shutdown failed', { error });
    }
    process.exit(exitCode);
}

let stoppingSince = 0;

/** npm 으로 켜면 Ctrl+C 한 번이 신호 두 번으로 온다. 1초가 지나 다시 누르면 기다리지 않고 끝낸다. */
function onStopSignal(signal: NodeJS.Signals): void {
    if (stoppingSince === 0) {
        stoppingSince = Date.now();
        void shutdown();
    } else if (signal === 'SIGINT' && Date.now() - stoppingSince > 1000) {
        process.exit(1);
    }
}

if (!EnvironmentLoader.isDevelopment()) {
    process.on('SIGTERM', onStopSignal);
    process.on('SIGINT', onStopSignal);
}
```

- **신호 처리기는 하나만 두세요.** 둘이면 먼저 끝난 쪽이 프로세스를 끝내 나머지가 잘립니다. 마지막 요청까지 끝난 뒤 DB 에 쓸 것이 있으면 `await app.drain(); await 저장(); await app.shutdown();` 순서로 적으세요. `app.shutdown()` 바로 앞에 적으면 요청을 아직 받는 중에 실행됩니다. 이 순서에서는 요청과 확장의 일을 차례로 기다리므로 유예가 두 번 쓰일 수 있습니다.
- **0.6 이하에서 만든 프로젝트**의 `src/index.ts` 에는 이 코드가 없습니다. 위 코드를 `app.start()` 앞에 넣고, `app.start()` 의 `.catch` 첫 줄에 `if (stoppingSince > 0) return;` 을 더하세요. 부팅 중에 신호를 받으면 `app.start()` 가 실패로 끝나기 때문입니다.
- **개발 중에는**(`NODE_ENV=development`) 신호를 받는 즉시 끝납니다. 열린 연결을 기다리느라 재시작이 늦어지지 않게 하기 위해서입니다. 실행 중인 작업은 잘립니다.
- 1초가 지나 Ctrl+C 를 다시 누르면 기다리지 않고 끝냅니다. Windows 에는 SIGTERM 이 없어, 다른 프로그램이 끝내면 기다리지 않습니다.
- **걸리는 시간:** 대개 바로 끝나지만, 끝나지 않는 일이 있으면 유예(25초)에 최대 13초가 더 듭니다(확장의 정리 5초, DB 3초, 로그 5초). 플랫폼이 강제로 끝내는 시간보다 짧아야 합니다. Kubernetes 의 기본 30초에는 `SHUTDOWN_DRAIN_MS=15000` 이 맞습니다. `docker stop` 의 기본 10초는 모자라니 `docker stop -t 40` 처럼 늘리세요. 늘릴 수 없다면 `5000` 으로 두세요. 멈춘 일이 없을 때는 10초 안에 끝납니다.

## 핵심 특징

### 1. Convention over Configuration (CoC) 패러다임

**Ruby on Rails**에서 유명해진 설계 원칙을 따릅니다. 복잡한 설정 파일 없이 폴더 구조가 곧 URL 경로가 되는 관례 기반 시스템입니다.

```
app/routes/api/users/route.ts       → GET /api/users          (완전 자동)
app/db/default/schema.prisma        → DB 'default' 자동 등록   (완전 자동)
app/repos/user.repository.ts        → repo.getRepository('user') (codegen 필요)
app/injectable/auth/jwt/export.module.ts → injected.authJwtExport   (codegen 필요)
```

라우팅과 DB 발견은 **제로 설정**(파일 배치만으로 동작)이며, Repository와 DI는 **관례 + 코드 생성** 방식으로 동작합니다. 자세한 수준별 구분은 [관례 적용 수준](#관례-적용-수준) 표를 참고하세요.

### 2. Multi-tenant Architecture (멀티 테넌트 아키텍처)

**SaaS 애플리케이션**에서 사용하는 패턴으로, 하나의 애플리케이션에서 여러 데이터베이스를 동시 관리합니다. 

```
app/db/user/ → 사용자 데이터베이스 (스키마 + 클라이언트)
app/db/analytics/ → 분석 데이터베이스 (스키마 + 클라이언트)
app/db/logs/ → 로그 데이터베이스 (스키마 + 클라이언트)
```

**설계 원칙**:
- **DB 폴더**: 순수 데이터 구조 정의 (Prisma 스키마 + 자동 생성 클라이언트)
- **Repository**: 실제 비즈니스 로직과 데이터 조작 처리
- **관계**: DB와 Repository는 1:1 또는 1:n 관계로 유연하게 구성 가능

### 3. Dependency Injection (의존성 주입) + Auto-wiring

**Spring Framework**의 핵심 개념인 의존성 주입을 TypeScript 환경에 적용했습니다. 폴더 구조 기반으로 자동 타입 생성 및 Auto-wiring을 지원합니다.

### 4. Code Generation (코드 자동 생성)

**GraphQL Code Generator**나 **Prisma Client**처럼 Repository, Injectable 폴더를 기반으로 TypeScript 타입을 자동 생성합니다. 폴더명과 파일명이 camelCase 키워드로 변환되어 IntelliSense 지원됩니다.

### 5. Zero Runtime Dependencies Import

**Deno**의 철학을 차용하여 런타임에서 import 구문 없이 모든 의존성에 접근할 수 있습니다. 컴파일 타임에 의존성 그래프가 구성되어 타입 안전성을 보장합니다.

### 6. File-based Routing + Auto-discovery

**Next.js**의 파일 기반 라우팅과 **NestJS**의 Auto-discovery를 결합했습니다. 서버 시작 시 자동으로 라우트, 미들웨어, 리포지터리를 스캔하고 등록합니다.





---

## 📖 문서 네비게이션

**◀️ 이전**: [📋 문서 색인](./00-documentation-index.md)  
**▶️ 다음**: [🛣️ 라우팅 시스템](./02-routing-system.md)
