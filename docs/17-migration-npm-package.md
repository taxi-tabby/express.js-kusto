# npm 패키지로 전환

> 코어를 `src/core` 에 복사해 두는 대신 npm 패키지 `@expressjs-kusto/core` 로 설치하는 방식입니다. **0.3.0 부터 쓸 수 있습니다.** 지금 방식(`kusto update`)은 0.4.0 까지 함께 제공합니다. 그 뒤의 버전은 npm 으로만 나옵니다.
>
> 0.2.12 이하에서는 먼저 `kusto update` 로 0.2.13 까지 올리고 [11](./11-migration-0.2.9.md)~[14](./14-migration-0.2.13.md)번 문서를 따르세요. 라우트와 CRUD 의 동작이 바뀌었고, 전환 도구는 이를 검사하지 않습니다.

바꾸면 코어를 `npm install` 로 갱신하고, 코어의 의존성도 함께 맞춰집니다. `src/app` 의 코드와 `@core`·`@lib`·`@ext` import 는 고치지 않습니다.

## 1. 미리 보기

프로젝트 루트에서 실행합니다. 아무 파일도 바꾸지 않습니다.

```bash
npx @expressjs-kusto/core migrate
```

`Cannot migrate yet` 가 나오면 먼저 해결해야 합니다.

| 나온 말 | 할 일 |
|---|---|
| `Commit or discard these changes first` | 커밋하거나 되돌립니다. 되돌릴 수 있게 하려면 작업 폴더가 깨끗해야 합니다. |
| `Git does not track ...`, `Git is told to ignore changes ...` | git 으로 되돌릴 수 없는 상태입니다. 파일을 커밋하거나 `skip-worktree`·`assume-unchanged` 표시를 풉니다. |
| `This project uses Express 4` | 먼저 0.2.13 으로 올립니다. |
| `... this is a workspace package` | 모노레포 안의 패키지는 지원하지 않습니다. 이 문서의 2·3번 항목을 직접 하고, `package.json`·`tsconfig*.json` 의 별칭과 `clean` 스크립트의 경로는 코어가 실제로 설치된 `node_modules` 를 가리키게 하세요. |
| `These files in src/core are ... your changes` | 배포한 적 없는 내용의 파일입니다. [직접 고친 코어](#4-코어를-직접-고쳤다면)를 보세요. |

## 2. 전환

```bash
npx @expressjs-kusto/core migrate --apply
```

- 패키지를 설치합니다(`pnpm-lock.yaml`·`yarn.lock` 이 있으면 pnpm·yarn 으로).
- `package.json` 의 스크립트·`bin`·`_moduleAliases`, `tsconfig*.json` 의 별칭과 `include` 를 고칩니다. `updater:*` 와 `typecheck:core-strict` 스크립트는 지웁니다.
- `src/index.ts` 와 `webpack.config.js` 는 원본 그대로일 때만 새 내용으로 바꿉니다.
- `src/core`, `bin/kusto.js`, `tsconfig.core-strict.json`, 그리고 `tests/` 에서 고치지 않은 프레임워크 자체 테스트(`*.test.ts`)를 지웁니다. 직접 쓰거나 고친 테스트는 남습니다.
- git 이 무시하는 파일은 다시 생성되는 것만 지웁니다. 예전 업데이터의 백업 같은 파일은 `src/core` 에 남기고 알려 줍니다.
- 빌드와 타입 검사를 실행합니다. 서버는 켜지 않으므로 커밋하기 전에 직접 켜서 확인하세요.

되돌리려면 `git restore .` 뒤에 의존성을 다시 설치합니다.

## 3. 직접 해야 하는 것

도구가 바꾸지 않고 `You need to do` 로 알려 주는 것입니다. 있으면 빌드를 건너뛰고 종료 코드 1 로 끝나므로, 고친 뒤 `npm run build` 를 실행하세요.

- **고쳤거나 다른 이름을 쓰는 `src/index.ts`**: `./core` 로 시작하는 import 를 `@expressjs-kusto/core` 로 바꿉니다. 별칭을 등록하기 전의 import 에는 별칭을 쓸 수 없습니다. `is not exported` 오류가 나는 경로는 계속 지원하지 않는 내부 파일입니다. `@expressjs-kusto/core` 에서 가져올 수 있는지 먼저 보세요. 0.2.13 이하에서 왔다면 `ensureGenerated`, `../.kusto/generated`, `../.kusto/build` 를 읽는 줄도 추가합니다. 위치는 `bootEnv` 다음, 나머지 코어 import 앞입니다.
- **고쳤거나 다른 이름을 쓰는 `webpack.config.js`**: 코어를 번들에 넣습니다. 빠뜨리면 운영 서버가 시작되지 않습니다.

  ```js
  externals: [nodeExternals({ allowlist: [/^@expressjs-kusto\/core(\/|$)/] })];
  ```

- **`../core/...` 처럼 상대 경로로 코어를 쓰는 파일**: 패키지 이름이나 별칭으로 바꿉니다.
- **서버를 거치지 않고 코어를 쓰는 스크립트와 테스트**: `No project is registered` 오류가 나면 [16번 문서 2절](./16-migration-core-register.md)대로 등록 파일을 먼저 import 합니다. 도구가 찾아 주지 않습니다.

`Notes` 는 서버를 켜는 데는 영향이 없지만 확인이 필요합니다.

- **코어만 쓰던 의존성**: 지워도 됩니다. 설정 파일이나 명령줄에서만 쓰는 패키지는 도구가 알아보지 못할 수 있으니 확인하고 지우세요.
- **`src/core` 나 없어진 스크립트를 언급하는 파일**: 템플릿에서 온 `.github/workflows/auto-release.yml` 은 프레임워크 배포용이므로 지웁니다. `test.yml` 에서는 `typecheck:core-strict` 단계를 지웁니다. 그대로 두면 CI 가 실패합니다. `jest.config.ts` 의 `coverageThreshold` 에 `./src/core/...` 가 있으면 `jest --coverage` 가 실패하므로 그 항목을 지웁니다.
- 테스트가 하나도 남지 않았다면 `npm test` 는 "No tests found" 로 실패합니다. 테스트를 쓰기 전까지는 `jest --passWithNoTests` 를 쓰세요.

## 4. 코어를 직접 고쳤다면

도구는 고친 코어를 자동으로 합치지 않습니다. 조용히 기능을 잃을 수 있기 때문입니다. 파일마다 다음 순서로 확인하세요.

1. 새 버전에 이미 들어간 수정인지 봅니다. 그렇다면 원본으로 되돌립니다.
2. [확장](./10-extension-system.md)이나 `src/app` 의 미들웨어·모듈로 옮길 수 있는지 봅니다.
3. 둘 다 아니면 이슈나 PR 로 프레임워크에 제안합니다. 당장 필요하면 전환한 뒤 `patch-package` 로 유지할 수 있습니다.

그 전까지는 지금 방식을 계속 쓰면 됩니다.

## 5. 전환한 뒤의 갱신

```bash
npm install @expressjs-kusto/core@latest
```

`kusto update` 는 파일을 바꾸지 않고 이 명령을 알려 줍니다. 명령은 전처럼 `npm run db -- ...` 나 `npx kusto ...` 로 실행합니다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [⬆️ 0.3.0 마이그레이션](./16-migration-core-register.md)
**▶️ 다음**: [⬆️ 0.4.0 마이그레이션](./18-migration-0.4.0.md)
