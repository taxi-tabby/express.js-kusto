# 0.3.0 마이그레이션 가이드

> **`kusto update` 로 0.2.13 에서 0.3.0 으로 올릴 때.** `npm run dev`, `npm start`, `npm run build` 는 고칠 것 없이 동작합니다. CI, 서버 밖에서 코어를 쓰는 스크립트, 소스로 실행하는 컨테이너는 아래를 확인하세요.
>
> 0.3.0 부터는 코어를 `src/core` 에 복사하는 대신 npm 패키지로 설치할 수도 있습니다. zip 업데이트는 0.4.0 이 마지막입니다. 바꾸는 방법은 [npm 패키지로 전환](./17-migration-npm-package.md)에 있고, 지금 하지 않아도 됩니다.

코어는 이제 `src/app` 을 직접 읽지 않습니다. `npm run generate` 가 만든 `.kusto/generated/` 가 모듈·저장소·DB 의 목록과 타입을 코어에 등록합니다. 전에는 `src/core/lib/types/generated-*.ts` 에 있었고 git 에 커밋했지만, 새 폴더는 커밋하지 않습니다.

## 1. CI 와 새로 받은 저장소: 타입 검사와 테스트 전에 생성합니다

생성 파일이 저장소에 없으므로, 만들지 않으면 `injected.*` 와 `getRepository()` 가 모두 타입 오류가 됩니다. `package.json` 은 업데이트가 고치지 않으니 직접 추가하세요.

```json
"scripts": {
    "postinstall": "node -e \"try{require('./src/core/scripts/generate').generateAll()}catch(e){console.warn('[kusto] type generation skipped: '+e.message)}\"",
    "pretypecheck": "npm run generate"
}
```

또는 CI 에서 `npm ci` 와 Prisma client 생성 뒤에 `npm run generate` 를 실행하세요. `tsconfig.json` 을 비롯해 `include` 를 적은 설정에는 `.kusto/generated/**/*.ts` 를 추가하세요. 점으로 시작하는 폴더는 `**/*.ts` 에 포함되지 않습니다.

## 2. 서버 밖에서 코어를 쓰는 스크립트: 등록 파일을 먼저 싣습니다

작업(job), 시드, 테스트처럼 `src/index.ts` 를 거치지 않는 코드는 코어보다 먼저 등록 파일을 import 합니다. 별칭을 등록한 다음이어야 합니다.

```typescript
import * as path from 'path';
import { registerModuleAliases } from '../core/external/moduleAliases';
registerModuleAliases(path.resolve(__dirname, '../..')); // 프로젝트 루트

import '../../.kusto/generated';
import { repositoryManager } from '@lib/data/database/repositoryManager';
```

스크립트는 `npx ts-node --files src/jobs/my-job.ts` 처럼 `--files` 를 붙여 실행하세요. 미들웨어가 쓰는 `req.with`, `req.kusto` 타입까지 함께 실립니다.

등록하지 않고 모듈이나 저장소를 실으면 `No project is registered` 오류가 납니다. 등록할 것이 없는 테스트는 `registerProject({})` 를 부르세요(`@core/register`).

## 3. 소스로 실행하는 컨테이너: 이미지에서 미리 생성합니다

`ts-node` 로 켤 때마다 `.kusto/generated/` 를 갱신합니다. 프로젝트 폴더에 쓸 수 없는 컨테이너는 이미지를 만들 때 `npm run generate` 를 실행해 두세요. 갱신에 실패하면 경고만 남기고 있던 파일을 씁니다. 기본 `Dockerfile` 처럼 `dist/server.js` 를 실행하면 해당하지 않습니다.

## 4. 사라진 이름

`@lib/types/generated-*` 경로의 타입은 그대로 쓸 수 있습니다. 다음은 없어졌습니다.

| 전 | 지금 |
|----|------|
| `MODULE_REGISTRY`, `MIDDLEWARE_REGISTRY`, `REPOSITORY_REGISTRY`, `MIDDLEWARE_PARAM_MAPPING` | `getProject()` 의 `modules`, `middlewares`, `repositories`, `middlewareParams` (`@core/register`) |
| `PrismaManagerWrapOverloads`, `PrismaManagerClientOverloads` | `PrismaManager` 의 메서드 타입 |

이 이름이나 `@core/tmp` 경로를 쓰는 테스트가 프로젝트에 남아 있으면(전 템플릿의 `tests/unit/codegen`, `bundling`, `dependency-injector`, `load-routes` 등) 실패합니다. 프레임워크 자체를 검사하는 테스트이므로 지우거나 새 템플릿의 것으로 바꾸세요.

---

## 📖 문서 네비게이션

**◀️ 이전**: [🔐 인증 가이드](./15-authentication.md)
**▶️ 다음**: [📦 npm 패키지로 전환](./17-migration-npm-package.md)
