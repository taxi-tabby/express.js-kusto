# 0.7.0 마이그레이션 가이드

> **0.6.x → 0.7.0.** `CRUD()` 가 응답에 내보낼 필드를 반드시 적어야 합니다. 적지 않은 앱은 부팅되지 않습니다. **`CRUD()` 를 쓰지 않으면 고칠 것이 없습니다.**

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

---

## 📖 문서 네비게이션

**◀️ 이전**: [⬆️ 0.6.0 마이그레이션](./22-migration-0.6.0.md)
