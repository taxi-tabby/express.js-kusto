# @expressjs-kusto/core

[Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) 프레임워크의 코어입니다. `src/core` 를 프로젝트에 복사하는 대신 npm 으로 설치합니다.

`src/core` 를 쓰는 기존 프로젝트는 `npx @expressjs-kusto/core migrate` 로 바꿉니다. 기본은 미리보기이고 `--apply` 를 붙여야 파일을 바꿉니다. [전환 안내](https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/17-migration-npm-package.md)

## 설치

```bash
npm install @expressjs-kusto/core express@5 @prisma/client@7
npm install -D prisma@7 typescript@5 ts-node @types/node @types/express
```

**Prisma 는 7 을 씁니다.** 버전을 적지 않으면 8 이 설치되는데, 8 은 `PrismaClient` 가 없는 다른 ORM 이라 이 프레임워크에서 동작하지 않습니다. `npm audit fix --force` 도 8 로 바꾸므로 쓰지 마세요.

DB 어댑터는 쓰는 것만 설치합니다: `@prisma/adapter-pg@7`, `@prisma/adapter-mariadb@7`, `@prisma/adapter-better-sqlite3@7`.

pnpm 을 쓰면 `pnpm-workspace.yaml` 에 다음을 추가하세요. `src/app/db` 에 생성된 Prisma 클라이언트가 이 패키지를 프로젝트 최상위에서 찾습니다.

```yaml
publicHoistPattern: ['@prisma/client-runtime-utils']
```

## 별칭

`tsconfig.json` 의 `paths`:

```json
"@core/*": ["./node_modules/@expressjs-kusto/core/*"],
"@lib/*": ["./node_modules/@expressjs-kusto/core/lib/*"],
"@ext/*": ["./node_modules/@expressjs-kusto/core/external/*"]
```

`package.json` 의 `_moduleAliases`:

```json
"@core": "./node_modules/@expressjs-kusto/core",
"@lib": "./node_modules/@expressjs-kusto/core/lib",
"@ext": "./node_modules/@expressjs-kusto/core/external"
```

`package.json` 의 `exports` 에 있는 경로만 계속 지원합니다. 별칭으로는 다른 파일도 열리지만 예고 없이 바뀔 수 있습니다.

별칭을 등록하기 전에 실행되는 `src/index.ts` 에서는 패키지 이름으로 import 하세요.

```typescript
import { registerModuleAliases } from '@expressjs-kusto/core/external/moduleAliases';
```

## `kusto` 명령

설치하면 `kusto` 명령이 함께 들어옵니다. 프로젝트의 하위 폴더에서도 실행할 수 있고, 파일 경로 옵션은 실행한 폴더가 기준입니다. 프로젝트는 `@expressjs-kusto/core` 를 의존성으로 적은 가장 가까운 `package.json` 으로 찾으므로, 모노레포에서는 앱마다 의존성을 적어야 합니다.

```bash
npx kusto db generate --all        # Prisma 클라이언트 생성
npx kusto db migrate -d default -t dev -n "init"
npx kusto generate                 # 프레임워크 타입 생성
npx kusto extensions build         # 확장의 빌드 훅 실행
npx kusto monitor                  # 실행 중인 개발 서버의 상태
```

코어는 npm 으로 갱신합니다. `kusto update` 는 파일을 바꾸지 않고 이 명령을 알려 준 뒤 종료 코드 1 로 끝납니다.

```bash
npm install @expressjs-kusto/core@latest
```

## 타입과 목록 생성

모듈·저장소·DB 의 타입은 `.kusto/generated/` 에 생성됩니다. 서버를 소스로 켤 때 자동으로 갱신되고, 직접 실행할 수도 있습니다.

```bash
npx kusto generate
```

## 운영 번들

코어를 **번들에 포함해야 합니다.** webpack 이 넣는 값으로 운영 경로를 고르기 때문에, 밖에 두면 서버가 시작되지 않습니다.

```js
externals: [nodeExternals({ allowlist: [/^@expressjs-kusto\/core(\/|$)/] })];
```
