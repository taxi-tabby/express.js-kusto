# 0.2.13 마이그레이션 가이드

> **0.2.12 → 0.2.13.** `CRUD()` 를 쓰는 프로젝트는 1번을 고쳐야 부팅됩니다.

## 1. `CRUD()` 에 여는 액션을 적어야 합니다

`only` 도 `except` 도 없으면 타입 검사가 실패하고 부팅이 멈춥니다. 전에는 인증 없이 생성·수정·삭제까지 모두 열렸습니다.

```typescript
// 0.2.12
router.CRUD('default', 'post');

// 0.2.13: 필요한 것만
router.CRUD('default', 'post', { only: ['index', 'show'] });

// 0.2.13: 전과 똑같이 모두
router.CRUD('default', 'post', { only: ['index', 'show', 'create', 'update', 'destroy', 'recover'] });
```

이미 `only` 나 `except` 를 적은 라우트는 고칠 것이 없습니다. 고치는 김에 쓰기 액션마다 인증이 걸려 있는지 확인하세요. 방법은 [인증 가이드](./15-authentication.md)에 있습니다.

## 2. `after` 훅이 실패해도 요청은 성공입니다

| 0.2.12 | 0.2.13 |
|--------|--------|
| 저장은 됐는데 500(또는 훅이 던진 상태)으로 답함 | 평소의 성공 상태. `data` 는 식별자만 담고 `meta.afterCommitFailed: true` |
| `/atomic` 에서 한 훅이 실패하면 나머지 `after` 훅이 실행되지 않음 | 나머지도 모두 실행하고 실패한 작업에만 표시 |

- `after` 훅에서 오류를 던져 요청을 막던 코드가 있다면 `before` 훅으로 옮기세요. 전에도 저장은 막지 못했습니다.
- 저장한 뒤 `serialize` 함수가 실패할 때도 같습니다.
- 실패는 `CRUD after hook failed`, `CRUD response failed` 오류 로그로 확인합니다.

## 3. 그 밖에

- **라이선스**: MIT 로 정하고 `LICENSE` 파일을 추가했습니다. `package.json` 의 표기는 ISC 였습니다.
- **인증 가이드**: 전의 문서 예제는 보호 미들웨어의 구현이 빠져 있었고, 요청 제한 예제는 아무것도 막지 않았습니다. 그 예제를 복사해 쓰고 있다면 [인증 가이드](./15-authentication.md)의 7절 표대로 실제로 막히는지 확인하세요.

---

## 📖 문서 네비게이션

**◀️ 이전**: [⬆️ 0.2.12 마이그레이션](./13-migration-0.2.12.md)
