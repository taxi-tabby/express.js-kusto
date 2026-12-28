# 0.4.0 마이그레이션 가이드

> **0.3.x → 0.4.0.** `CRUD()` 가 적지 않은 것을 열지 않도록 기본값을 바꿨습니다. 생성이나 수정을 여는 `CRUD()` 는 **옵션을 하나 더 적어야 부팅됩니다.**
>
> 0.7.0 이상으로 바로 올린다면 아래 예제에 `serialize` 와 `serializeIncludes` 도 필요합니다. [0.7.0 마이그레이션](./23-migration-0.7.0.md)을 함께 보세요.

## 1. 생성·수정에는 `allowedAttributes` 가 필요합니다

`create` 나 `update` 를 여는 `CRUD()` 에 없으면 부팅이 실패하고, 오류에 모델 이름이 나옵니다. 전에는 `role` 같은 필드까지 클라이언트가 정할 수 있었습니다.

```typescript
router.CRUD('default', 'user', {
    only: ['index', 'show', 'create', 'update'],
    allowedAttributes: ['name', 'email', 'posts'], // 필드와 관계
});
```

목록에 없는 속성을 보내면 400 입니다. 클라이언트가 실제로 보내는 이름을 확인해서 적으세요. 훅이 정하는 값은 적지 않아도 됩니다. 전처럼 전부 받으려면 `allowedAttributes: 'all'` 로 적습니다.

## 2. 관계는 `allowedIncludes` 에 적은 것만 열립니다

**부팅 오류 없이 응답이 바뀌므로 꼭 확인하세요.** 적지 않은 `CRUD()` 에서는 다음이 막힙니다(`defaultIncludes` 에 적은 관계는 열려 있습니다).

| 요청 | 0.4.0 |
|---|---|
| `?include=author` | 400 `INCLUDE_NOT_ALLOWED` |
| `?select=author.name` | 400 |
| `?filter[author.name_eq]=Kim`, `?sort=author.name` | 400 (`allowedFilters`/`allowedSorts` 에 적었으면 그대로 됨) |
| `GET /posts/1/author`, `GET /posts/1/relationships/author` | 404 |

```typescript
router.CRUD('default', 'post', {
    only: ['index', 'show'],
    allowedIncludes: ['author', 'comments.author'],
    serializeIncludes: { author: { pick: ['name'] } }, // 관계 모델의 필드는 전부 나가므로 감출 것을 뺍니다
});
```

전처럼 모두 열려면 `allowedIncludes: 'all'` 입니다. 관계를 바꾸는 요청은 이 옵션이 아니라 `allowedAttributes` 를 따릅니다.

## 3. 삭제된 행은 허용해야 보입니다

`?include_deleted=true` 는 이제 403 입니다. 쓰는 곳이 있으면 허용할 요청을 정하세요.

```typescript
softDelete: {
    enabled: true,
    field: 'deletedAt',
    allowIncludeDeleted: (req) => req.user?.role === 'admin',
}
```

## 4. 본문 한도가 50MB 에서 1MB 로 줄었습니다

JSON 과 폼 본문이 1MB 를 넘으면 413 입니다. 이미지를 base64 로 담는 등 큰 본문을 받는 앱은 `src/app/routes/middleware.ts` 에서 올리세요. 프록시 라우트로 전달하는 JSON 과 폼 본문에도 적용됩니다. `*_FILE` 업로드는 그대로입니다.

```typescript
export default [...defaultGlobalMiddleware({ bodyLimit: '10mb' })];
```

## 5. 삭제 훅의 실패가 응답에 나옵니다

완전 삭제와 관계 변경은 성공하면 전처럼 204 입니다. 저장은 됐지만 `after` 훅이 실패했을 때만 200 과 `{ "meta": { "afterCommitFailed": true } }` 로 답합니다. 204 만 성공으로 보는 클라이언트는 2xx 를 성공으로 보게 고치세요.

## 확인하는 방법

1. `CRUD(` 를 모두 찾아 `create`·`update` 를 여는 곳에 `allowedAttributes` 를 적습니다. `only` 로 연 곳은 `npm run typecheck` 가 찾아 주고, `except` 로 연 곳은 부팅할 때 나옵니다.
2. 클라이언트 코드에서 `include=`, `include_deleted`, 관계 경로를 찾아 필요한 관계만 `allowedIncludes` 에 적습니다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [📦 npm 패키지로 전환](./17-migration-npm-package.md)
**▶️ 다음**: [⬆️ 0.5.0 마이그레이션](./19-migration-fewer-dependencies.md)
