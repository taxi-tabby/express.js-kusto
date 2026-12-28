# 0.7.0 마이그레이션 가이드

> **0.6.x → 0.7.0.** 고칠 수 있는 곳은 셋입니다.
>
> 1. **`CRUD()`** 가 응답에 내보낼 필드를 반드시 적어야 합니다. 적지 않은 앱은 부팅되지 않습니다. (1~4)
> 2. **`_VALIDATED` 라우트의 타입**이 정확해져 타입 검사에서 새 오류가 나올 수 있습니다. 실행은 거의 같습니다. (5)
> 3. **종료 처리**를 `app.shutdown()` 하나로 바꾸는 것을 권합니다. 그대로 둬도 전처럼 동작합니다. (6)

전에는 `serialize` 를 적지 않으면 모델의 모든 필드가 나갔습니다. `passwordHash` 가 있는 모델을 읽기만 열어도 해시가 공개되고, 나중에 스키마에 더한 필드도 바로 공개됐습니다.

`^0.6.x` 범위로는 올라가지 않습니다.

```bash
npm install @expressjs-kusto/core@latest
```

## 1. 이미 새어 나간 필드가 있는지 보기

올리기 전에 `src/app/routes` 에서 `CRUD(` 를 찾아, `serialize` 가 없는 모델에 비밀번호 해시, 토큰, 내부 메모 같은 필드가 있는지 보세요. 있었다면 그 라우트에 접근할 수 있던 사람은 값을 읽을 수 있었습니다. 필요하면 토큰을 새로 발급하고 비밀번호를 바꾸게 하세요.

## 2. `serialize` 적기

`index`, `show`, `create`, `update`, `recover` 중 하나라도 열면 적어야 합니다. `only: ['destroy']` 는 필요 없습니다.

```typescript
router.CRUD('default', 'user', {
    only: ['index', 'show'],
    serialize: { pick: ['name', 'email'] }, // 추가
});
```

- `id`(`primaryKey`)는 적지 않아도 나갑니다.
- `pick` 에 없는 필드는 필터와 정렬에도 쓸 수 없어 400 입니다. 클라이언트가 쓰던 조건이 있다면 필드를 `pick` 에 넣거나, 감춘 채 조건으로만 쓰게 하려면 `allowedFilters`·`allowedSorts` 에 적으세요. 이 경우 조건의 결과로 값을 짐작할 수 있습니다.
- 전과 똑같이 전부 내보내려면 `serialize: 'all'` 입니다. 공개해도 되는 모델에만 쓰세요.
- 이미 `serialize` 를 적은 라우터는 그대로 둡니다.

## 3. 연 관계에 `serializeIncludes` 적기

`allowedIncludes` 나 `defaultIncludes` 를 적었다면 관계마다 내보낼 필드를 고릅니다.

```typescript
router.CRUD('default', 'post', {
    only: ['index', 'show'],
    allowedIncludes: ['author', 'comments.author'],
    serialize: { pick: ['title', 'author', 'comments'] }, // 관계 이름도 적는다
    serializeIncludes: {
        author: { pick: ['name'] },
        comments: { pick: ['body', 'author'] },
    },
});
```

- **`pick` 에는 관계 이름도 적으세요.** 빠뜨리면 그 관계는 응답에서 사라지고, 부팅할 때 `never returned` 경고가 남습니다.
- 모델마다 하나면 됩니다. 위의 `comments.author` 는 `author` 와 같은 모델이라 따로 적지 않았습니다.
- 전과 똑같이 하려면 `serializeIncludes: 'all'` 입니다.

## 4. 확인하기

```bash
npm run typecheck
npm run dev
```

빠뜨린 `serialize` 는 타입 검사에서, 관계의 필드는 부팅할 때 나옵니다. 부팅 오류는 고칠 라우트 파일을 한꺼번에 보여 주고 모델 이름과 적을 내용을 함께 알립니다. 파일마다 처음 걸린 하나만 나오므로 부팅될 때까지 고치세요. 그다음 응답에 필요한 필드가 모두 있는지 화면이나 테스트로 확인하세요.

옵션을 변수에 담아 넘긴다면 객체 전체에 `as const` 를 붙여야 타입이 맞습니다.

```typescript
const options = { only: ['index'], serialize: { pick: ['title'] } } as const;
router.CRUD('default', 'post', options);
```

`beforeIndex`/`beforeShow` 훅에서 관계를 `include` 로 더하면서 `includeMerge` 를 쓴다면, 그 관계는 부팅 검사가 알 수 없으니 `serializeIncludes` 에 직접 적으세요.

## 5. `_VALIDATED` 의 새 타입 오류

| 스키마 | 전 | 0.7.0 |
|---|---|---|
| `type: 'string', enum: ['a', 'b']` | `string` | `'a' \| 'b'` |
| `type: 'array', enum: ['a', 'b']` | `any[]` | `('a' \| 'b')[]` |
| `type: 'object', properties: {...}` | `any` | 적은 하위 필드. 선택 필드와 선택 객체는 `null` 도 포함 |

- **없는 값과 비교한 곳**(`role === 'guest'`)과 **선언하지 않은 하위 필드를 읽은 곳**은 실제로 늘 거짓이거나 `undefined` 였습니다. 코드나 스키마를 고치세요.
- **하위 필드가 `null` 일 수 있다는 오류**는 선택 필드에서 나옵니다. 꼭 있어야 하면 스키마에 `required: true` 를 적고, 아니면 `null` 을 처리하세요.
- **공유하는 필드 조각**(`const zip = { type: 'string' as const, required: true }`)이나 함수가 만든 필드는 `required` 가 `boolean` 으로 넓어져 `null` 일 수 있는 것으로 나옵니다. 조각에 `satisfies FieldSchema` 나 `as const` 를 붙이세요.
- **기본값**은 검사하지 않고 넣으므로, 목록이나 하위 필드에 맞지 않으면 그 타입도 더해집니다(`enum: ['asc'], default: 'none'` → `'asc' | 'none'`).
- `enum` 에는 문자열, 숫자, 불리언, `null` 만 적을 수 있습니다. `unknown[]` 처럼 종류를 알 수 없는 목록은 타입을 좁히세요. 스키마의 `enum` 을 읽는 코드는 `readonly` 배열로 받습니다.
- 응답 스키마의 `enum` 도 `ResponseBody` 가 검사합니다. `string` 변수를 돌려주던 곳은 변수의 타입을 좁히세요.
- **실행도 하나 바뀝니다:** `properties` 를 적은 선택 객체나 `items` 를 적은 선택 배열에 빈 문자열 `''` 을 보내면 이제 422 입니다. 전에는 객체나 배열 대신 `''` 이 핸들러에 갔습니다. `null` 은 그대로 통과합니다.
- 스키마에서 타입을 꺼내는 `ValidatedData` 가 생겼습니다. [요청 검증](./02-routing-system.md)의 "타입" 을 보세요.

## 6. 종료 처리

새 프로젝트는 종료 신호를 받으면 처리 중인 요청을 마치고 끝납니다. `src/index.ts` 는 프로젝트의 파일이라 업데이트로 바뀌지 않으니, 있던 종료 함수를 [이 코드](./01-core-architecture.md#서버-수명-keep-alive-와-종료-드레인)로 바꾸세요. 종료 함수가 없던 프로젝트에도 넣는 것을 권합니다.

**socket·schedule·queue 확장을 쓴다면 먼저 0.2.0 이상으로 올리세요.** 0.1.0 은 `app.shutdown()` 이 기다릴 줄 모르므로 실행 중인 작업이 잘립니다. 올리지 않는다면 지금의 종료 함수를 그대로 두세요.

```bash
npm install @expressjs-kusto/socket@latest @expressjs-kusto/schedule@latest @expressjs-kusto/queue@latest
```

종료 함수가 여러 확장의 `stop()` 을 부르고 있었다면 모두 지워도 됩니다. 확장이 `onShutdown` 으로 스스로 정리합니다. 단 `jobs.stop(120_000)` 처럼 **시간을 적었다면** 가장 긴 것을 `app.shutdown(120_000)` 이나 `SHUTDOWN_DRAIN_MS` 에 옮기세요. 옮기지 않으면 25초 뒤에 잘립니다. 이 시간은 요청과 모든 확장에 함께 적용됩니다.

`app.drain()` 과 `app.stop()` 사이에서 DB 에 쓰던 것이 있다면 `await app.drain(); await 저장(); await app.shutdown();` 순서로 두세요. 이때는 유예가 두 번 쓰일 수 있습니다: 요청을 기다리는 데 한 번, 확장의 일을 기다리는 데 한 번. 플랫폼의 제한 시간이 짧으면 유예를 절반으로 줄이세요.

## Node.js 버전

`engines` 를 Prisma 7 이 받는 버전에 맞췄습니다: 20.19 이상의 20.x, 22.12 이상의 22.x, 24 이상. 21, 23 과 22.0~22.11 에서는 npm 이 경고하고, Yarn 1 이나 `engine-strict` 설정에서는 설치가 실패합니다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [⬆️ 0.6.0 마이그레이션](./22-migration-0.6.0.md)
