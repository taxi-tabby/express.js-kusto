# 🗄️ 데이터베이스 관리

> **멀티 데이터베이스 지원과 Prisma 통합**
> 폴더 기반 스키마 관리와 `npm run db` CLI 를 통한 효율적인 데이터베이스 운영
> **연결 에러 발생 시 lazy 자동 재연결 (서버리스/긴 idle 환경 지원)**

## 🔌 자동 재연결 정책

Express.js-Kusto 의 `PrismaManager` 는 **쿼리 실행 중 연결 에러를 감지하면** 재연결한 뒤, **다시 보내도 안전한 쿼리만** 재시도한다. AWS Lambda / Vercel / Cloud Run 같이 인스턴스가 idle 후 깨어나는 환경에서 첫 쿼리가 깨지는 문제를 자동으로 흡수하기 위한 설계.

### 동작 모델

| 항목 | 동작 |
|------|------|
| 트리거 | `getWrap()` Proxy 가 감싼 클라이언트의 쿼리 실행 중 connection-class 에러 발생 시 |
| 재시도 대상 | 연결 전에 실패한 쿼리(연결 거부, 풀 대기 초과 등)는 전부. 보낸 뒤 끊긴 경우(P1017, ECONNRESET 등)는 **읽기만** — 쓰기·raw·트랜잭션은 이미 반영됐을 수 있어 오류로 끝난다 (`databaseErrors.ts`) |
| 동시 재연결 | DB 마다 한 번에 하나. 먼저 핑을 보내 이미 살아 있으면 그대로 쓴다 |
| 부팅 | DB 에 닿지 못해도 클라이언트는 등록된 채 남아, DB 가 살아나면 다음 쿼리에서 연결된다 |
| `/healthz` | `getCachedHealth()` — 실제 쿼리(제한 3초), 5초 캐시 |
| 백오프 | 지수 백오프 (시도당 약 ×1.5, 상한 8초) |
| 최대 재시도 | `MAX_RECONNECTION_ATTEMPTS = 3` |
| 누적 실패 후 쿨다운 | `RECONNECTION_COOLDOWN_MS = 30000` (30초) |
| 주기적 헬스 체크 | **없음** — 재연결은 실패한 쿼리 경로에서만 trigger |
| 환경 자동 감지 | **없음** — 모든 환경에서 동일한 정책 사용 |

`prismaManager.ts` 의 상수 (`MAX_RECONNECTION_ATTEMPTS`, `RECONNECTION_COOLDOWN_MS`) 가 단일 진실의 원천. 환경별 분기나 별도의 `checkInterval` 설정은 코드에 존재하지 않는다.

### 사용 방법

```typescript
// 1) Repository 내부에서 사용 — 권장
//    BaseRepository.client getter 가 내부적으로 getWrap() 사용 → 재연결 자동
class UserRepository extends BaseRepository<'default'> {
    protected getDatabaseName(): 'default' { return 'default'; }
    async list() { return this.client.user.findMany(); }
}

// 2) 라우트 핸들러에서 직접 — 재연결이 필요한 경우 getWrap() 명시
async (req, res, injected, repo, db) => {
    const wrapped = req.kusto.db.getWrap('default');
    const users = await wrapped.user.findMany();  // 연결 에러 시 자동 재연결
}
```

### `getClient()` / `getClientSync()` vs `getWrap()`

| 메서드 | 반환 | 자동 재연결 | 비고 |
|--------|------|-------------|------|
| `getWrap(name)` | 재연결 Proxy 로 감싼 클라이언트 | ✅ | Repository / 라우트 권장 경로 |
| `getClient(name)` | raw 클라이언트 (Promise) | ❌ | 성능 우선 / dev 모드 무결성 검증만 추가 |
| `getClientSync(name)` | raw 클라이언트 (sync) | ❌ | 동기 접근이 필요한 내부 도구용 |

서버리스 환경에서 자동 재연결을 받으려면 `getWrap()` 또는 Repository 의 `this.client` 를 사용한다. `getClient()` 의 JSDoc 도 동일한 안내를 명시.

### 헬스 체크

`PrismaManager.healthCheck()` 는 외부 호출용 on-demand 메서드다. 자동으로 주기 실행되지 않으며, 모니터링 엔드포인트나 readiness probe 에서 명시적으로 호출해 사용한다.

## 📂 폴더 기반 데이터베이스 구조

Express.js-Kusto는 `src/app/db/` 폴더 구조를 기반으로 자동으로 데이터베이스를 인식합니다.

```
src/app/db/
├── default/                # 기본 데이터베이스 (저장소 기본 포함)
│   ├── schema.prisma       # Prisma 스키마 파일
│   ├── seed.ts             # 초기 데이터 시딩 (선택)
│   └── client/             # 생성된 Prisma 클라이언트 (자동 생성)
└── ...                     # 추가 데이터베이스 폴더 (예: analytics, audit 등)
```

각 폴더는 독립적인 데이터베이스를 나타내며, 각자의 스키마와 클라이언트를 가집니다. 폴더명은 `BaseRepository<'폴더명'>` 의 제네릭 인자와 `router.CRUD('폴더명', ...)` 의 첫 인자로 그대로 사용됩니다.

## 🛠️ 데이터베이스 CLI 사용법

프로젝트에서는 별도 설치 없이 `npm run db --` 명령어를 사용하여 데이터베이스를 관리합니다.

### 기본 사용법
```bash
npm run db -- <명령어> [옵션]
```

## 🛠️ 명령어 목록

| 명령어 | 설명 | 옵션 | 예시 |
|--------|------|------|------|
| **기본 명령어** |
| `list` | 사용 가능한 모든 데이터베이스 목록 표시 | - | `npm run db -- list` |
| `generate` | Prisma 클라이언트 생성 | `-a` (전체), `-d <db>` (특정 DB) | `npm run db -- generate -a`<br>`npm run db -- generate -d default` |
| `studio` | Prisma Studio 열기 | `-d <db>` (필수) | `npm run db -- studio -d default` |
| **마이그레이션 관리** |
| `migrate` | 스키마 변경사항 관리 | `-t <type>`, `-n <name>`, `-d <db>` | `npm run db -- migrate -t dev -n "add_profile" -d default`<br>`npm run db -- migrate -t reset -d default`<br>`npm run db -- migrate -t status -d default` |
| **데이터 관리** |
| `seed` | 초기 데이터 삽입 | `-a` (전체), `-d <db>` (특정 DB) | `npm run db -- seed -d default`<br>`npm run db -- seed -a` |
| `pull` ⚠️ | DB 스키마를 Prisma 스키마로 가져오기 | `-d <db>` (필수) | `npm run db -- pull -d default` |
| `push` ⚠️ | Prisma 스키마를 DB에 강제 적용 | `-d <db>`, `--accept-data-loss` | `npm run db -- push -d default --accept-data-loss` |
| **유틸리티** |
| `validate` | Prisma 스키마 파일 유효성 검사 | `-d <db>` (필수) | `npm run db -- validate -d default` |
| `execute` | 원시 SQL 명령 실행 | `-d <db>`, `-c <command>` | `npm run db -- execute -d default -c "SELECT COUNT(*) FROM User;"` |
| `debug` | 디버깅 정보 표시 | - | `npm run db -- debug` |
| `version` | Prisma CLI 버전 정보 | - | `npm run db -- version` |
| `rollback` ⚠️ | 마이그레이션 롤백 (위험) | `-d <db>`, `-t <target>`, `--list`, `--preview` | `npm run db -- rollback -d default -t 1` |
| `migrate -t diff` | 스키마 차이를 SQL 로 출력 | `--from-empty`/`--from-schema`/`--from-config-datasource`, `--to-schema`/`--to-config-datasource`, `--script` | `npm run db -- migrate -t diff -d default --from-empty --script` |
| `migrate -t resolve` | 마이그레이션 상태를 직접 표시 | `--applied <이름>` 또는 `--rolled-back <이름>` | `npm run db -- migrate -t resolve -d default --applied 20240101_init` |

> 실패하거나 보안 코드를 취소하면 종료 코드는 1 이다. 여러 DB 를 한꺼번에 돌리면 끝까지 진행한 뒤 실패한 DB 를 모아 알린다.
> `rollback` 은 마이그레이션 폴더를 `src/app/db/<db>/migrations-backup/<시각>/` 에 백업하고, 실패하면 되돌린다.

> `-d` 인자는 `src/app/db/` 의 폴더명이며 코드베이스에 실제 존재해야 한다. 기본 저장소에는 `default` 폴더만 들어 있다.

> **⚠️ 위험 표시**: 해당 명령어는 데이터 손실 위험이 있어 이중 보안 확인이 필요합니다.


## 🔒 보안 기능

데이터베이스 CLI는 위험한 작업에 대해 이중 보안 확인을 요구합니다:

- **위험 작업**: `reset`, `pull`, `push`, `rollback`
- **보안 코드**: 무작위 4자리 영숫자 코드를 두 번 입력해야 함
- **강제 대기**: `deploy` 같은 특정 작업은 추가 대기 시간 필요

## 💡 실전 워크플로우

### 🚀 프로젝트 초기 설정
```bash
# 1. 데이터베이스 목록 확인
npm run db -- list

# 2. 모든 데이터베이스의 Prisma 클라이언트 생성
npm run db -- generate -a

# 3. 스키마 검증
npm run db -- validate -d default

# 4. 마이그레이션 생성 및 적용
npm run db -- migrate -t dev -n "initial_schema" -d default
```

### 🔄 개발 중 스키마 변경
```bash
# 1. schema.prisma 파일 수정

# 2. 변경사항 마이그레이션 생성
npm run db -- migrate -t dev -n "add_user_field" -d default

# 3. 마이그레이션 상태 확인
npm run db -- migrate -t status -d default
```

### 🌱 초기 데이터 세팅
```bash
# 1. seed.ts 파일 작성

# 2. 시드 데이터 실행
npm run db -- seed -d default

# 3. Prisma Studio로 데이터 확인
npm run db -- studio -d default
```

### 🔍 개발 시 유용한 명령어
```bash
# 스키마 검증
npm run db -- validate -d default

# SQL 직접 실행 (예: 데이터 개수 확인)
npm run db -- execute -d default -c "SELECT COUNT(*) FROM User;"

# 디버그 정보 확인
npm run db -- debug -d default
```

## ⚡ 자동 타입 생성

`npm run db -- generate -a` 실행 시 자동으로 생성되는 파일들:

1. **Prisma 클라이언트**: `src/app/db/{database}/client/`
2. **타입 안전한 접근**: KustoManager를 통한 완전한 타입 지원


## 📋 Prisma 스키마 구성

각 데이터베이스 폴더의 `schema.prisma` 파일은 다음과 같이 **반드시** 구성해야 합니다:

```prisma
generator client {
  provider = "prisma-client-js"
  output   = "client"
}

datasource db {
  provider = "postgresql"
  // url 은 적지 않는다 (Prisma 7 CLI 가 거부). 폴더 이름으로 정해진다.
  // 예: src/app/db/default/ → DEFAULT__KUSTO_RDB_URL 환경변수 사용
}

// 여기에 모델 정의...
```

### 🔧 스키마 구성 규칙

| 설정 | 값 | 변경 가능 여부 | 설명 |
|------|----|----|------|
| `generator.provider` | `"prisma-client-js"` | ❌ 필수 | Prisma 클라이언트 생성기 |
| `generator.output` | `"client"` | ❌ 필수 | 클라이언트 출력 폴더 |
| `datasource.provider` | `"postgresql"` 등 | Prisma 지원 내에서 자율 | 데이터베이스 타입 (자동 감지됨) |
| `datasource.url` | 생략 | ❌ 적지 않음 | Prisma 7 은 스키마의 `url` 을 거부한다. 폴더명 컨벤션이 적용된다 |

> **⚠️ 중요**: `generator` 설정은 프레임워크 동작을 위해 반드시 유지해야 합니다. `datasource.provider`는 자동 감지되어 적절한 드라이버 어댑터가 로드됩니다. PostgreSQL 어댑터는 기본 포함이고, MySQL(`@prisma/adapter-mariadb@7`)과 SQLite(`@prisma/adapter-better-sqlite3@7`)는 직접 설치해야 합니다.

### Prisma 는 7 을 씁니다

Prisma 8 은 7 의 다음 버전이 아니라 새로 만든 ORM 입니다. `PrismaClient` 와 `findMany` 같은 쿼리, `prisma generate` 가 없어 이 프레임워크에서 동작하지 않습니다. Prisma 7 은 2028년 6월 22일까지 버그와 보안 수정을 받습니다. 그 뒤의 계획은 [아래](#prisma-7-이후의-계획)에 있습니다.

- `npm install prisma` 처럼 버전을 적지 않으면 8 이 설치됩니다. `prisma@7`, `@prisma/client@7` 로 적으세요.
- `npm audit fix --force` 는 Prisma 를 8 로 바꿉니다. `effect` 와 `mysql2` 경고는 `package.json` 에 다음을 넣고 `npm install` 하면 없어집니다. 새 템플릿에는 들어 있습니다.

```json
"overrides": {
    "@prisma/config": { "effect": "^3.22.1" },
    "prisma": { "mysql2": "^3.24.7" }
}
```
>
> 두 어댑터는 그 DB 를 쓰는 프로젝트에만 필요합니다. 설치하지 않아도 타입 검사와 빌드는 통과하고, 해당 provider 의 DB 가 있으면 부팅할 때 설치 명령을 로그로 알려 줍니다. 번들에 포함되지 않고 실행할 때 `node_modules` 에서 읽으므로 `dependencies` 에 설치하세요.

### Prisma 7 이후의 계획

2026년 12월 기준의 방향이며, 바뀌면 이 절을 고칩니다.

**지금은 7 을 유지합니다.** Prisma 8 의 정식 지원은 PostgreSQL 뿐이고, 이 프레임워크가 지원하는 MySQL 과 SQLite 는 아직 Early Access 입니다([DB 별 상태](https://www.prisma.io/docs/orm/supported-databases)). 7 로 만든 프로젝트를 지금 고칠 필요는 없습니다.

| 시기 | 할 일 |
|---|---|
| 지금 | Prisma 7 의 수정 버전을 따라갑니다. `kusto db` 는 8 이 설치되면 멈추고 되돌리는 명령을 알려 줍니다 |
| MySQL·SQLite 가 8 에서 정식 지원될 때, 늦어도 2027년 하반기 | 8 지원 방식을 정하고 이 문서에 적습니다 |
| 2028년 6월 22일 전 | 옮길 곳과 옮기는 방법을 갖춘 버전을 냅니다. 준비되지 않으면 7 의 지원 종료를 릴리스 노트로 먼저 알립니다 |

**우선 검토하는 방식은 7 옆에 8 을 선택 기능으로 더하는 것입니다.** Prisma 는 PostgreSQL 에서 두 버전을 같은 DB 에 함께 연결해 [라우트별로 옮기는 방법](https://www.prisma.io/docs/guides/upgrade-prisma-orm/postgresql-incremental)을 안내합니다. 이렇게 하면 한 번에 모든 쿼리를 다시 쓰지 않아도 됩니다.

나중에 고칠 곳을 줄이려면 지금부터 이렇게 하세요.

- 쿼리는 라우트 핸들러가 아니라 저장소(`src/app/repos/`)에 둡니다. 옮길 때 저장소만 고치면 됩니다.
- 저장소는 Prisma 의 조회 옵션(`where`, `include`)을 인자로 받지 말고 `findByEmail(email)` 처럼 필요한 값을 받습니다.
- 8 에 없는 `$extends` 를 새로 쓰지 않습니다.
- `CRUD()` 의 HTTP 요청과 응답은 Prisma 의 형식이 아니므로 클라이언트는 영향을 받지 않습니다. Prisma 조건을 직접 쓰는 `scope` 와 `beforeIndex`·`beforeShow` 훅은 고쳐야 할 수 있습니다.

> **DB 를 쓰지 않는 서비스**: `src/app/db/` 를 비우거나 지워도 `npm run build` 와 부팅이 됩니다. 0.2.12 이전에 만든 프로젝트는 `webpack.config.js` 가 `kusto update` 로 바뀌지 않으므로, `src/app/db/**` 를 복사하는 두 패턴에 `noErrorOnMissing: true` 를 직접 추가해야 합니다.

### 📌 환경변수 결정 규칙

DB URL 환경변수의 이름은 폴더명에서 자동으로 정해집니다.

**규칙**: `{FOLDER_NAME}__KUSTO_RDB_URL` (폴더명을 `UPPER_SNAKE_CASE`로 변환 + `__KUSTO_RDB_URL`)

| DB 폴더 | 환경변수명 |
|---------|-----------|
| `src/app/db/default/` | `DEFAULT__KUSTO_RDB_URL` |
| `src/app/db/analytics/` | `ANALYTICS__KUSTO_RDB_URL` |
| `src/app/db/myDatabase/` | `MY_DATABASE__KUSTO_RDB_URL` |

> **참고**: `.env.template` 파일에 예시가 포함되어 있습니다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [🛣️ 라우팅 시스템](./02-routing-system.md)  
**▶️ 다음**: [🔌 의존성 주입 시스템](./04-injectable-system.md)
