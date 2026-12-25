# Express.js-Kusto 프로젝트

[Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) 로 만든 REST API 서버입니다. 프레임워크는 npm 패키지 `@expressjs-kusto/core` 로 설치되고, 이 프로젝트의 코드는 모두 `src/app` 에 있습니다.

## 시작하기

```bash
npm install
npm run dev
```

http://localhost:3000 에서 시작 화면을, http://localhost:3000/docs 에서 API 문서를 볼 수 있습니다. 설정은 `.env` 에 있습니다. 없으면 `.env.template` 을 복사해 만드세요.

데이터베이스를 쓰려면 `src/app/db/default/schema.prisma` 에 모델을 적고 `.env` 에 `DEFAULT__KUSTO_RDB_URL` 을 적은 뒤 실행합니다. 기본은 PostgreSQL 입니다.

```bash
npm run db -- migrate -t dev -n "init" -d default
```

데이터베이스가 필요 없으면 `src/app/db/default` 폴더와 `src/app/repos/example.repository.ts` 를 지우세요.

## 폴더

| 폴더 | 내용 |
|---|---|
| `src/app/routes` | 폴더 구조가 그대로 URL 이 됩니다. `users/[id]/route.ts` → `/users/:id` |
| `src/app/db` | 폴더 하나가 데이터베이스 하나입니다. |
| `src/app/repos` | 데이터베이스 작업을 모은 저장소 클래스 |
| `src/app/injectable` | 핸들러에 주입되는 모듈과 미들웨어 |
| `src/app/extensions` | 확장을 켜는 파일 |
| `src/app/views` | EJS 화면 |

폴더마다 쓰는 방법을 적은 `AGENTS.md` 가 있습니다.

## 명령

| 명령 | 하는 일 |
|---|---|
| `npm run dev` | 개발 서버. 파일을 고치면 다시 시작합니다. |
| `npm run build`, `npm run serve` | 운영 번들을 만들고 실행합니다. |
| `npm run typecheck`, `npm run lint`, `npm test` | 검사. 테스트는 `tests/**/*.test.ts` 에 둡니다. |
| `npm run db -- <명령>` | Prisma 마이그레이션, 클라이언트 생성 등. `npm run db -- --help` |
| `npx kusto monitor` | 실행 중인 개발 서버의 상태 |

프레임워크는 `npm install @expressjs-kusto/core@latest` 로 갱신합니다.

`Dockerfile` 은 `package-lock.json` 을 씁니다. pnpm 이나 yarn 을 쓴다면 설치 부분을 바꾸세요.

## 문서

[프레임워크 문서](https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/00-documentation-index.md)
