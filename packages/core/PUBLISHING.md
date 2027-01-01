# `@expressjs-kusto/core` 배포

시험판은 `1.2.3-beta.4` 형식으로 `beta` 태그에, 정식 버전은 `latest` 태그에 올립니다. 정식 버전은 루트 `package.json` 의 버전과 같아야 합니다. 시험판을 내려고 루트 버전을 바꾸지 마세요. 정식 버전이 배포됩니다.

npm 에 올린 버전 번호는 지워도 다시 쓸 수 없습니다.

저장소 루트에서는 `npm publish` 가 거부됩니다(`"private": true`, `--dry-run` 은 통과한 것처럼 보입니다). 저장소 전체가 `kusto-server` 로 올라가는 것을 막으려는 것이므로 지우지 마세요. 만든 패키지에는 이 표시가 없습니다.

## 명령

이 저장소에서 `npm install` 을 한 뒤 씁니다. 배포를 시작하는 것은 `publish` 하나이고, 나머지는 이 컴퓨터에서만 동작합니다.

| 명령 | 하는 일 |
|---|---|
| `npx kusto release status` | `package.json`, GitHub, npm, 템플릿의 버전을 보여 줍니다. |
| `npx kusto release version patch` | 다음 버전으로 올립니다. `minor`, `major`, `1.2.3` 도 됩니다. 커밋은 하지 않습니다. |
| `npx kusto release build` | npm 패키지와 새 프로젝트 템플릿을 `.kusto/release` 에 만듭니다. 하나만 만들려면 `package` 나 `template` 을 붙입니다. |
| `npx kusto release test` | 만든 것을 새 프로젝트에 설치해 써 봅니다. CI 와 같은 시험이고 몇 분 걸립니다. |
| `npx kusto release publish 1.2.3-beta.4` | npm 배포 워크플로를 `main` 에서 실행합니다. 시험판을 내거나 정식 버전을 다시 시도할 때 씁니다. GitHub CLI(`gh`)가 필요합니다. |

## 첫 배포 (사람이 직접, 한 번)

npm 의 자동 배포 설정은 패키지 설정 화면에 있어서, 패키지가 먼저 있어야 합니다. `@expressjs-kusto` 조직에 배포할 수 있는 계정으로, 최신 `main` 을 받은 깨끗한 폴더에서 실행합니다.

```bash
npm ci
npm login
node packages/core/build.js .kusto/package 0.3.0-beta.0
npm publish ./.kusto/package --tag beta --dry-run
npm publish ./.kusto/package --tag beta
```

처음 올린 버전은 `--tag beta` 로 올려도 `latest` 가 될 수 있습니다. `npm view @expressjs-kusto/core dist-tags` 로 확인하세요. 정식 버전을 내면 `latest` 가 그 버전으로 바뀝니다.

## 자동 배포 연결 (한 번)

먼저 GitHub 저장소의 Settings → Environments 에서 `npm-publish` 환경을 만듭니다.

- Deployment branches and tags: Selected branches and tags 를 고르고 `main` 만 추가합니다.
- Required reviewers: 배포를 승인할 사람을 넣는 것을 권합니다.

이 환경이 없으면 워크플로가 보호 규칙 없는 환경을 자동으로 만듭니다. 그러면 저장소에 쓸 수 있는 누구나 다른 브랜치에서 배포할 수 있으므로, npm 을 연결하기 전에 만들어야 합니다.

그다음 npmjs.com 의 패키지 설정 → Trusted publishing → GitHub Actions 에 다음을 적습니다. 대소문자를 구분합니다.

| 항목 | 값 |
|---|---|
| Organization or user | `taxi-tabby` |
| Repository | `express.js-kusto` |
| Workflow filename | `npm-publish.yml` |
| Environment name | `npm-publish` |
| Allowed actions | `npm publish` 를 켬 |

연결하고 2일 안에 이 방식으로 한 번 배포해야 합니다. 지나면 설정이 만료되어 다시 만들어야 합니다.

배포에 성공하면 Publishing access 를 "Require two-factor authentication and disallow tokens" 로 바꿉니다. 저장된 토큰으로는 배포할 수 없게 됩니다.

## 그다음부터

**정식 버전은 루트 `package.json` 의 버전을 올리는 PR 을 병합하면 배포됩니다.** 병합 전에 CI 가 통과했는지 확인하세요. 배포 워크플로는 패키지를 새 프로젝트에 설치해 시험하지만, 단위·통합 테스트는 돌리지 않습니다.

1. `Auto Release Framework` 가 GitHub 릴리스를 만듭니다. 그 버전의 릴리스가 이미 있으면 아무것도 배포하지 않습니다.
2. 이어서 `Publish npm package` 를 실행합니다. 패키지를 시험한 뒤 npm 에 배포합니다. npm 토큰은 쓰지 않습니다.

시험판은 `npx kusto release publish 1.2.3-beta.4` 로 직접 배포합니다. GitHub 의 Actions → Publish npm package → Run workflow 에서 `main` 을 고르고 버전을 적어도 같습니다.

npm 에서 받을 수 있게 되면 그 버전을 쓰는 새 프로젝트를 `template` 브랜치에 올립니다. 시험판은 `template-beta` 에 올립니다. `create-kusto-app` 이 받는 브랜치이고 자동으로 만들므로 직접 고치지 마세요.

중간에 실패하면 실패한 실행의 Re-run failed jobs 로 이어서 합니다. 배포는 됐는데 `template` 작업만 실패했을 때도 같습니다. 패키지를 고쳐야 한다면 고친 PR 을 병합한 뒤, 같은 버전으로 `npx kusto release publish` 를 실행합니다.

병합한 뒤 배포를 한 번 더 확인하고 싶으면 `npm-publish` 환경에 Required reviewers 를 지정하세요. 승인할 때까지 배포가 기다립니다.

시험판은 이렇게 확인합니다.

```bash
npx create-kusto-app my-app --ref template-beta
```

정식 버전은 다음 순서로 냅니다.

1. 시험판의 `template-beta` 로 만든 프로젝트가 동작하는지 확인합니다.
2. `npx kusto release version` 으로 버전을 올린 PR 을 병합합니다. npm 과 `template` 까지 자동으로 배포됩니다. GitHub 릴리스에는 zip 이 없습니다. 예전 프로젝트의 업데이터가 마지막 zip 인 0.4.0 을 계속 찾을 수 있도록 GitHub 의 Latest 표시는 0.4.0 에 남습니다. 직접 옮기지 마세요.
