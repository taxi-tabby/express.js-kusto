# 🔄 업데이트

프레임워크는 npm 패키지 `@expressjs-kusto/core` 로 나옵니다.

## npm 으로 설치한 프로젝트

```bash
npm install @expressjs-kusto/core@latest
```

올리기 전에 [문서 목록](./00-documentation-index.md)에서 지금 버전과 새 버전 사이의 마이그레이션 가이드를 확인하세요. 설치한 뒤에는 `npm run build` 로 확인합니다. 되돌리려면 전 버전을 적어 다시 설치합니다.

`kusto update` 는 파일을 바꾸지 않고 이 명령을 알려 줍니다.

## `src/core` 가 있는 프로젝트

GitHub 릴리스의 zip 으로 `src/core` 를 갱신하던 방식은 0.4.0 으로 끝났습니다. npm 패키지로 옮기세요.

```bash
npx @expressjs-kusto/core@latest migrate           # 바뀔 것만 보여 줍니다
npx @expressjs-kusto/core@latest migrate --apply   # 적용합니다
```

자세한 내용은 [전환 안내](./17-migration-npm-package.md)에 있습니다.

0.2.12 이하라면 먼저 프로젝트에 들어 있는 업데이터로 0.4.0 까지 올립니다(`npx kusto update apply`). 그다음 0.2.9 부터의 마이그레이션 가이드를 따르고 옮깁니다. 0.4.0 의 zip 은 계속 받을 수 있습니다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [🔄 CRUD 라우터](./06-crud-router.md)
**▶️ 다음**: [📋 CRUD 스키마 API](./08-crud-schema-api.md)
