# 📋 Express.js-Kusto Framework 문서 색인

> **완전한 문서 가이드**  
> 초보자부터 전문가까지, 모든 수준의 개발자를 위한 체계적인 학습 경로



## 📚 전체 문서 목록

### 기본 문서 (필수)

| 순서 | 문서 | 소요 시간 | 난이도 | 설명 |
|------|------|-----------|--------|------|
| 1 | **[🏗️ 핵심 아키텍처](./01-core-architecture.md)** | 10분 | ⭐ | Application, Core 클래스의 역할과 초기화 과정 |
| 2 | **[🛣️ 라우팅 시스템](./02-routing-system.md)** | 15분 | ⭐⭐ | ExpressRouter를 이용한 API 엔드포인트 구현 |
| 3 | **[🗄️ 데이터베이스 관리](./03-database-management.md)** | 20분 | ⭐⭐ | 멀티 DB 지원, Prisma 스키마, npm run db CLI |
| 4 | **[🔌 의존성 주입 시스템](./04-injectable-system.md)** | 15분 | ⭐⭐ | Injectable 폴더를 통한 모듈 및 미들웨어 관리 |
| 5 | **[🗂️ 리포지터리 패턴](./05-repository-pattern.md)** | 15분 | ⭐⭐ | Repos 폴더를 통한 데이터 액세스 레이어 구현 |
| 6 | **[🔄 CRUD 라우터](./06-crud-router.md)** | 20분 | ⭐⭐⭐ | CRUD 자동화 생성 및 관계형 쿼리 최적화 |
| 7 | **[🔄 업데이트 시스템](./07-update-system.md)** | 5분 | ⭐ | 최신 코드 베이스로 업데이트 |
| 8 | **[📋 CRUD 스키마 API](./08-crud-schema-api.md)** | 10분 | ⭐⭐ | 개발 모드 전용 스키마 정보 조회 API |
| 9 | **[📊 실시간 모니터(kusto monitor)](./09-dev-monitor.md)** | 5분 | ⭐ | 실행 중인 dev 서버를 htop 형 TUI 로 실시간 관찰 |
| 10 | **[🧩 확장 시스템](./10-extension-system.md)** | 10분 | ⭐⭐⭐ | 코어 수정 없이 ExpressRouter 메서드/라이프사이클/빌드 훅을 추가하는 CoC 확장 |
| 11 | **[⬆️ 0.2.9 마이그레이션](./11-migration-0.2.9.md)** | 10분 | ⭐⭐ | Express 5 · `WITH()` 라우트 단위 · 클라이언트 IP 기본 불신 등 0.2.8 → 0.2.9 깨지는 변경 이행 |
| 12 | **[⬆️ 0.2.11 마이그레이션](./12-migration-0.2.11.md)** | 10분 | ⭐⭐ | CRUD 접근 규칙 · 폴더 단위 라우팅 · 검증 강화 등 0.2.10 → 0.2.11 동작 변경 이행 |
| 13 | **[⬆️ 0.2.12 마이그레이션](./13-migration-0.2.12.md)** | 5분 | ⭐ | CRUD 식별자·커서·외래 키, 선택형 DB 어댑터 등 0.2.11 → 0.2.12 동작 변경 이행 |
| 14 | **[⬆️ 0.2.13 마이그레이션](./14-migration-0.2.13.md)** | 3분 | ⭐ | `CRUD()` 의 액션 명시 필수, `after` 훅 실패 응답 |
| 15 | **[🔐 인증 가이드](./15-authentication.md)** | 15분 | ⭐⭐ | 로그인, 토큰 검증, CRUD 행 소유권의 동작하는 예제 |
| 16 | **[⬆️ 0.3.0 마이그레이션](./16-migration-core-register.md)** | 5분 | ⭐⭐ | 코어 등록 방식 전환: 생성 파일이 `.kusto/generated/` 로 옮겨져 CI·스크립트·컨테이너에서 바꿀 것 |
| 17 | **[📦 npm 패키지로 전환](./17-migration-npm-package.md)** | 10분 | ⭐⭐ | `src/core` 를 복사하는 대신 `@expressjs-kusto/core` 를 설치하는 방식으로 바꾸기 |
| 18 | **[⬆️ 0.4.0 마이그레이션](./18-migration-0.4.0.md)** | 5분 | ⭐⭐ | `CRUD()` 의 관계·받을 속성·삭제된 행이 닫힌 기본값으로 바뀜, 본문 한도 1MB |
| 19 | **[⬆️ 0.5.0 마이그레이션](./19-migration-fewer-dependencies.md)** | 5분 | ⭐ | 코어를 따라 설치되던 패키지, EJS 7, 로거, `kusto dev` |
| 20 | **[📝 로그](./20-logging.md)** | 5분 | ⭐ | `LOG_OUTPUTS` 로 남길 곳 고르기(콘솔·파일·CloudWatch), 다른 곳으로 보내기, 요청 ID 붙이기 |
| 21 | **[🧪 테스트](./21-testing.md)** | 5분 | ⭐⭐ | 부팅 검사, 모듈·미들웨어 바꿔 끼우기, 포트를 열지 않고 앱에 요청 보내기 |
| 22 | **[⬆️ 0.6.0 마이그레이션](./22-migration-0.6.0.md)** | 3분 | ⭐ | 배열 `items` 검증, 422 응답에 늘어난 필드, 새 경고 |
| 23 | **[⬆️ 0.7.0 마이그레이션](./23-migration-0.7.0.md)** | 5분 | ⭐ | `CRUD()` 가 내보낼 필드를 반드시 적기, 정확해진 검증 타입, `app.shutdown()` |





### 초기 실행 방법
1. git clone 또는 수동으로 파일을 받아서 npm 또는 패키지 매니저로 의존성을 설치
2. DB 연결 `app/db/...` 에서 연결 정보를 확인 후 `.env` 또는 `.env.prod`, `.env.dev` 로 연결 정보를 입력
3. `npm run db -- generate -a` 를 실행하여 prisma client 를 설치
4. `npm run db -- migrate -t dev -n "init" -d <db이름>` 또는 `npm run db -- push -d <db이름>` 를 실행하여 DB에 스키마를 배포
5. `npm run dev` 를 실행하여 서비스를 실행 





### 개발 도구 링크

개발 서버 실행 후 (`npm run dev`) 다음 URL에서 확인:

- **API 문서**: http://localhost:3000/docs
- **개발 대시보드**: http://localhost:3000/docs/dev
- **OpenAPI 스펙**: http://localhost:3000/docs/openapi.json
- **CRUD 스키마 API** (개발 모드 전용): http://localhost:3000/api/schema
- **헬스 체크 (readiness)**: http://localhost:3000/healthz — 정상 200 `{status:"ok"}`, degraded 503 `{status:"degraded"}`

## 📞 도움이 필요하다면

- **GitHub Issues**: 버그 리포트 및 기능 제안
- **코드 리뷰**: Pull Request를 통한 코드 개선

