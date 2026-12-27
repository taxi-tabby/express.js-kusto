# 🧪 테스트 (Testing)

새 프로젝트에는 Jest 설정(`jest.config.js`)이 들어 있습니다. 아래 예제는 `tests/` 폴더의 파일입니다. 요청을 보내는 테스트에는 supertest 도 설치하세요.

```bash
npm install -D supertest @types/supertest
```

코어를 쓰는 테스트는 `.kusto/generated` 를 먼저 import 합니다. 없으면 `No project is registered` 오류가 납니다. 이 폴더는 `npm install` 과 `npm run generate` 가 만듭니다.

## 부팅 검사

모듈이나 미들웨어 하나라도 실리지 않으면 서버가 켜지지 않습니다. 배포하기 전에 테스트로 확인합니다.

```typescript
// tests/boot.test.ts
import '../.kusto/generated';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';

it('모듈과 미들웨어가 모두 실린다', async () => {
    await expect(DependencyInjector.getInstance().initialize()).resolves.toBeUndefined();
});
```

실패하면 실리지 않은 항목의 이름이 모두 나옵니다. 생성자에서 리포지터리나 DB 를 쓰는 모듈이 있으면 이 방법은 실패합니다. 그때는 아래처럼 앱 전체를 부팅하세요. 라우트까지 함께 검사합니다.

## 앱에 요청 보내기

`Core` 를 초기화하면 포트를 열지 않고 실제 앱에 요청을 보낼 수 있습니다. 바꿀 모듈과 미들웨어는 **초기화하기 전에** `registerProject()` 로 덮어씁니다.

```typescript
// tests/orders.test.ts
import '../.kusto/generated';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { Core } from '@core/index';
import { getProject, registerProject } from '@core/register';

const sent: string[] = [];
class FakeMailSender {
    async send(to: string): Promise<void> {
        sent.push(to);
    }
}
const allow = () => (_req: Request, _res: Response, next: NextFunction) => next();

const core = Core.getInstance();

beforeAll(async () => {
    const project = getProject();
    registerProject({
        ...project,
        modules: { ...project.modules, mailSender: async () => ({ default: FakeMailSender }) },
        middlewares: { ...project.middlewares, authRequired: async () => ({ default: allow }) },
    });
    await core.initialize({ routesPath: './src/app/routes', viewsPath: './src/app/views' });
});

afterAll(() => core.stop());

it('주문하면 메일을 보낸다', async () => {
    const res = await request(core.app).post('/orders').send({ email: 'a@example.com' });
    expect(res.status).toBe(200);
    expect(sent).toEqual(['a@example.com']);
});
```

- 이름은 `injected.*` 와 `WITH()` 에 쓰는 이름입니다. 틀린 이름은 오류 없이 새 항목으로 더해지므로 원래 것이 그대로 쓰입니다.
- 값은 파일을 import 한 결과와 같은 모양입니다. 모듈은 `default` 가 클래스, 미들웨어는 `default` 가 미들웨어를 돌려주는 팩토리입니다.
- `core.stop()` 은 DB 연결을 닫습니다.

## 테스트 파일 하나에 앱 하나

`Core` 는 한 번만 초기화됩니다. 라우트 파일은 실릴 때 찾은 미들웨어를 계속 쓰므로, 그 뒤에 등록을 바꿔도 반영되지 않습니다. 다르게 구성한 앱이 필요하면 테스트 파일을 나누세요. Jest 는 파일마다 모듈을 새로 싣습니다.

한 파일 안에서 하려면 `jest.resetModules()` 를 부른 뒤 `.kusto/generated`, `@core/register`, `@core/index` 를 `require()` 로 다시 싣습니다. 파일 위쪽에서 import 한 것은 이전 앱의 것입니다.

## DB

가짜 Prisma 클라이언트로 바꿔 끼우는 공식 방법은 아직 없습니다. DB 를 쓰는 라우트는 테스트용 DB 로 검사하거나, DB 를 쓰는 모듈을 위의 방법으로 바꾸세요.

- `.env` 는 `src/index.ts` 가 읽으므로 테스트에는 적용되지 않습니다. `{FOLDER}__KUSTO_RDB_URL` 을 테스트를 실행하는 환경에 넣으세요. 없으면 `CRUD()` 를 쓰는 라우트가 있는 앱은 부팅하지 않습니다.
- DB 에 연결하지 못해도 부팅은 되지만, 세 번 시도하느라 DB 마다 2초 넘게 걸립니다. `beforeAll` 이 Jest 의 기본 제한 5초를 넘으면 `testTimeout` 을 늘리세요.

---

## 📖 문서 네비게이션

**◀️ 이전**: [📝 로그](./20-logging.md)
**▶️ 다음**: [⬆️ 0.6.0 마이그레이션](./22-migration-0.6.0.md)
