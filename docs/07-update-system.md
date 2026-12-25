# 🔄 업데이트 시스템

프레임워크 코어(`src/core`) 파일을 GitHub 릴리스에서 받아 안전하게 갱신하는 자체 업데이터.
코어를 `src/core` 에 두는 프로젝트에만 해당한다. npm 패키지로 설치했다면 `npm install @expressjs-kusto/core@latest` 로 갱신한다([전환 안내](./17-migration-npm-package.md)).

> **0.4.0 이 zip 업데이트를 제공하는 마지막 버전이다.** 그 뒤의 버전은 npm 패키지로만 나온다. 0.3.0 부터 [`migrate` 명령](./17-migration-npm-package.md)으로 바꿀 수 있다.

구현은 **`src/core/updater/`** 에 있으며, 통합 `kusto` CLI 의 `update` 서브커맨드로 노출된다.

> 업데이터가 쓰거나 지우는 파일은 허용 목록뿐이다: `src/core/**`(업데이터 자신인 `src/core/updater/` 와
> `src/core/lib/types/generated-*-types.ts` 3개는 제외), `docs/**`, `src/index.ts`, `bin/kusto.js`. 그 밖의 파일(`src/app/`, `.env`,
> `package.json`, `Dockerfile`, eslint 설정 등)은 패키지에 들어 있어도 적용하지 않고 목록만 알려 준다.

> ⚠️ **업데이터 자신은 `kusto update` 로 갱신되지 않는다.** 0.2.11 의 업데이터 수정(허용 목록, 빈 목록 거부,
> 백업 위치, 종료 코드)은 기존 설치에 자동으로 도달하지 않는다. 0.2.11 릴리스의 `src/core/updater/` 폴더를
> 직접 복사하고 `.gitignore` 에 `.kusto/` 가 없으면 추가한 뒤 `kusto update apply` 를 쓴다.

## 📦 구성 (`src/core/updater/`)

| 파일 | 역할 |
|------|------|
| `paths.ts` | 경로 단일 출처(SSOT): `PROJECT_ROOT` 등. updater 가 core 안에 있어 `__dirname` 깊이가 바뀌므로 모든 경로를 여기서 파생 |
| `checksum.ts` | 해시 SSOT — SHA-256 기본 + 파일맵 `algo` 필드 하위호환(없으면 md5) |
| `archive.ts` | zip-slip(경로 탈출) 방어 추출 |
| `analy.ts` | 허용 목록(`isFrameworkOwnedPath`)과 파일맵(`경로 → {checksum, algo}`) 생성. 만들 때와 적용할 때 같은 목록을 쓴다 |
| `dependencies.ts` | 프로젝트와 프레임워크의 `package.json` 의존성 비교 |
| `generate.ts` | 파일맵 + 소스를 zip 으로 패키징(릴리스 자산) |
| `compare.ts` | 현재 버전 vs 최신 릴리스 비교, 다운로드 URL 추출 |
| `update.ts` | 다운로드 → 검증 → 계획 → 백업 → 적용/롤백 |

## 📋 명령어

통합 CLI(권장):

```bash
kusto update check            # 최신 릴리스가 있는지 확인
kusto update apply            # 최신 업데이트 다운로드·적용(대화형 확인)
kusto update apply --dry-run  # 변경 미리보기만(파일 미수정)
kusto update apply --yes      # 비대화형(확인 생략)
kusto update apply --package ./update.zip   # 로컬 패키지로 오프라인 적용
kusto update build            # 릴리스 패키지 생성(메인테이너)
```

기존 npm 스크립트도 그대로 동작한다:

```bash
npm run updater:check      # = kusto update check
npm run updater:update     # = kusto update apply (인자: -- --dry-run 등)
npm run updater:generate   # = kusto update build
```

### `apply` 옵션

| 옵션 | 동작 |
|------|------|
| `--dry-run` | 생성/갱신/삭제 **계획만 출력하고 대상(프레임워크) 파일을 수정하지 않음**. (패키지는 임시 디렉터리에 받아 검증만 하고 정리하므로 네트워크/임시쓰기는 발생) |
| `-y, --yes` | 확인 프롬프트 생략(CI/자동화) |
| `--package <zip>` | GitHub 대신 로컬 zip 적용(오프라인/검증). 사용자 신뢰 기반 |
| `--keep-backup` | 성공 후에도 백업 디렉토리 보존 |

종료 코드: 적용 완료, 변경 없음, `--dry-run`, 확인에서 `n` 은 0. 실패와 답을 받지 못한 경우(입력이 닫힌 CI 등)는 1.

## 🔒 안전장치

- **자동 백업 + 롤백**: **파일 적용 단계**에서 변경/삭제 대상 파일을 백업하고, 그 단계 중 오류가 나면 자동 원복한다. 원복이 불완전하면 백업을 보존하고 경로를 안내한다. (적용 성공 이후의 설치맵/버전 기록 실패는 이미 올바르게 적용된 파일에는 영향이 없으며, 다음 실행에서 자동 수렴한다.) 과거의 "자동 백업/롤백 없음" 경고는 더 이상 유효하지 않다.
- **백업 위치**: `.kusto/update-backups/<시각>/`. 실행마다 새 폴더를 쓰므로 다음 실행이나 `--dry-run` 이 이전 백업을 지우지 않는다. 성공하면 지우지만, `--keep-backup` 이거나 로컬에서 수정된 파일을 덮어썼으면 남긴다.
- **로컬 수정 알림**: 직전 설치 이후 직접 고친 프레임워크 파일은 확인 전에 "덮어쓴다"고 목록으로 보여 준다.
- **의존성 알림**: 업데이터는 `package.json` 을 고치지 않는다. 새 버전이 요구하는 의존성과 다르면 목록을 출력하므로 직접 설치한다.
- **빈 목록 거부**: 파일맵에 프레임워크 파일이 하나도 없으면 아무것도 지우지 않고 실패한다.
- **zip-slip 방어**: 아카이브 엔트리가 추출 루트를 벗어나면(`../`/절대경로) 거부한다.
- **무결성 검증**: 추출된 소스 파일의 체크섬이 릴리스에 게시된 파일맵과 일치하는지 확인한다(손상/부분전송 탐지).
- **삭제 안전**: 직전 설치 맵 대비 사라진 프레임워크 파일만 삭제하되, 로컬에서 수정된 파일은 지우지 않고 경고 후 건너뛴다.
- **해시**: 신규 맵은 SHA-256(`algo: "sha256"`). 과거 맵(`algo` 없음)은 md5 로 해석해 하위호환.

## 🧠 변경 감지 / 삭제 감지

- 적용 성공 시 적용된 파일맵을 `src/core/updater/.installed-map.json` 에 보관한다. 이 기록이 없으면(첫 업데이트) 어떤 파일을 고쳤는지 알 수 없으므로, 덮어쓰는 파일을 모두 알리고 백업을 남긴다.
- 다음 업데이트에서 **이전 설치 맵 ∖ 새 맵** 을 계산해 삭제 대상을 찾는다(첫 업데이트는 삭제 없음).

## ⚠️ 신뢰 모델

업데이터는 **github.com 으로의 HTTPS 연결 + 릴리스 소유권**을 신뢰 기반으로 한다. 무결성 검증은
손상·부분전송과 "릴리스가 게시한 맵과 패키지의 일치"까지 보장하지만, **코드 서명이 없으므로
릴리스 자체를 위조할 수 있는 공격자에 대한 암호학적 진위(authenticity)는 보장하지 않는다.**
`--package` 로컬 적용은 사용자가 패키지 출처를 신뢰하는 경우에만 사용한다.

업데이트 전 git 커밋(또는 브랜치/태그 생성)을 권장한다 — 자동 백업이 있더라도 가장 확실한 복구 수단이다.

---

## 📖 문서 네비게이션

**◀️ 이전**: [🔄 CRUD 라우터](./06-crud-router.md)
**▶️ 다음**: [📋 CRUD 스키마 API](./08-crud-schema-api.md)
