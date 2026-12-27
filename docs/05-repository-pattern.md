# 05. Repository Pattern

Repository Pattern은 데이터 액세스 로직을 추상화하여 비즈니스 로직과 분리하는 설계 패턴입니다. 이 프레임워크에서는 `app/repos` 폴더를 통해 구현되며, route 핸들러에서 `repo` 파라미터를 통해 접근할 수 있습니다.

## 시스템 구조

Repository 시스템은 다음과 같은 구조로 구성됩니다:

### 1. `*.repository.ts` - Repository 구현체
- `BaseRepository`를 상속받은 데이터 액세스 클래스
- **단일 데이터베이스 담당**: 각 Repository는 1개의 데이터베이스만 담당
- 각 도메인별로 데이터베이스 CRUD 및 비즈니스 로직 구현
- Prisma Client를 통한 타입 안전한 데이터베이스 접근
- 파일명이 camelCase로 변환되어 자동 타입 생성
- **필수 구조**: BaseRepository 제네릭과 getDatabaseName() 메서드 구현 필수

### 2. `*.types.ts` - Repository 타입 정의
- Repository에서 사용되는 인터페이스와 타입 정의
- 입력 데이터, 출력 데이터, 필터 옵션 등의 타입
- Repository 클래스에서 import하여 사용

## Repository 필수 구조

모든 `*.repository.ts` 파일은 다음 구조를 반드시 지켜야 합니다:

```typescript
import { BaseRepository } from '@lib/data/database/baseRepository';

export default class XXXRepository extends BaseRepository<'xxx'> {
    protected getDatabaseName(): 'xxx' {
        return 'xxx';
    }
    
    // 메서드 구현...
}
```

### 구조 설명

1. **BaseRepository 제네릭**: 데이터베이스 이름을 문자열로 지정 (단일 DB만 지정)
2. **getDatabaseName() 메서드**: 반드시 구현해야 하는 추상 메서드
3. **반환값 강제**: getDatabaseName()의 반환값은 BaseRepository 제네릭과 동일해야 함
4. **단일 DB 원칙**: 각 Repository는 하나의 데이터베이스에만 접근

이 구조는 TypeScript의 타입 시스템에 의해 강제되므로 잘못 설정할 수 없습니다.

## 구현 예시

### 1. Repository Types (`*.types.ts`)

```typescript
// repos/product/item.types.ts

export interface ItemBase {
    id: bigint;
    uuid: string;
    name: string;
    description: string | null;
    price: number;
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
}

export interface ItemCreateData {
    name: string;
    description?: string;
    price: number;
    categoryId: bigint;
}

export interface ItemUpdateData {
    name?: string;
    description?: string;
    price?: number;
    isActive?: boolean;
}
```

### 2. Repository Implementation (`*.repository.ts`)

```typescript
// repos/product/item.repository.ts
import { BaseRepository } from '@lib/data/database/baseRepository';
import { ItemBase, ItemCreateData, ItemUpdateData } from './item.types';

export default class ItemRepository extends BaseRepository<'product'> {
    
    protected getDatabaseName(): 'product' {
        return 'product';
    }

    ...
}
```


#### BaseRepository 주요 기능

| 메서드 | 접근 제한자 | 설명 | 사용 예시 |
|--------|-------------|------|-----------|
| `getDatabaseName()` | `protected abstract` | 데이터베이스 이름 반환 (필수 구현) | `return 'user';` |
| `client` | `protected get` | 타입 안전한 Prisma 클라이언트 접근 | `this.client.user.findMany()` |
| `$transaction()` | `public async` | 고급 트랜잭션 처리 (재시도, 모니터링) | `await this.$transaction(async (tx) => {...})` |
| `$createDistributedOperation()` | `public` | 타입 안전한 분산 트랜잭션 작업 객체 생성 헬퍼 | `this.$createDistributedOperation('user', operation)` |
| `$runDistributedTransaction()` | `public async` | 분산 트랜잭션 실행, 실패 시 자동 롤백 처리 (⚠️ 사용 권장하지 않음) | `await this.$runDistributedTransaction(operations)` |
| `$batchOperation()` | `public async` | 작업 함수 배열을 `batchSize`(기본 100) 개씩 묶어 묶음마다 트랜잭션 하나로 실행 | `await this.$batchOperation(items.map((item) => (tx) => tx.item.create({ data: item })), 50)` |

#### `$transaction()` 의 기본값

`this.$transaction()` 은 격리 수준 `Serializable`, 시도 1회(재시도 없음), `maxWait` 5초, `timeout` 30초로 실행합니다. 호출할 때 두 번째 인자로 바꿀 수 있습니다.

앱 전체의 기본값을 바꾸려면 `BaseRepository` 대신 상속할 추상 클래스를 하나 둡니다. 파일 이름이 `.repository.ts` 로 끝나지 않으면 리포지터리로 등록되지 않습니다.

```typescript
// repos/appRepository.ts
import { BaseRepository } from '@lib/data/database/baseRepository';
import type { DatabaseClientMap, DatabaseNamesUnion } from '@core/register';

export abstract class AppRepository<T extends DatabaseNamesUnion> extends BaseRepository<T> {
    public override $transaction<R>(
        callback: (tx: DatabaseClientMap[T]) => Promise<R>,
        options?: Parameters<BaseRepository<T>['$transaction']>[1],
    ): Promise<R> {
        return super.$transaction(callback, {
            isolationLevel: 'ReadCommitted',
            retryAttempts: 3,
            ...options,
        });
    }
}
```

- `$batchOperation()` 도 이 기본값을 따릅니다.
- 재시도하면 콜백이 처음부터 다시 실행됩니다. 메일 발송처럼 되돌릴 수 없는 일은 콜백 밖에서 하세요.
- SQLite 는 `Serializable` 만 지원하므로 `isolationLevel` 을 바꾸지 마세요.

> **`this.client.$transaction()` 은 다릅니다.** Prisma 의 메서드를 그대로 부르므로 위 기본값이 적용되지 않습니다. Prisma 의 기본값은 `maxWait` 2초, `timeout` 5초로 더 짧고, 격리 수준은 DB 의 기본값입니다.

#### `$transaction()` 에러 전달과 `isExpectedError`

콜백 안에서 던진 에러는 **원본 객체 그대로** 호출부에 전달됩니다. 도메인 에러 클래스(`class DomainRejected extends Error`)를 던지면 호출부 `catch` 에서 `instanceof DomainRejected` 판정이 유지되며, `transactionId`/`attempts` 속성이 best-effort 로 덧붙여집니다(`Object.freeze` 된 에러는 그대로 던져집니다). `Error` 가 아닌 원시값만 `Error` 로 감싸집니다.

409 성격의 "예상된 업무 거절"이 인프라 장애와 같은 `log.Error` 로 찍히는 것을 막으려면 `isExpectedError` 옵션으로 옵트인하세요. `true` 를 돌려주는 에러는 `log.Debug` 로만 기록되고, 그 외(옵션 없음 포함)는 기존처럼 `log.Error` 입니다. 프레임워크는 에러 메시지를 보고 추측하지 않습니다.

```typescript
await this.$transaction(async (tx) => { /* ... throw new DomainRejected(...) */ }, {
    isExpectedError: (e) => e instanceof DomainRejected,
});
```

`isExpectedError` 자체가 던져도 호출부는 원본 에러를 받습니다(그 에러는 `log.Error` 로 기록됩니다).

#### 자동 재시도 규칙

**연결 오류 (`this.client` 가 자동 처리).** 다시 보내도 두 번 반영되지 않는 경우만 재연결 후 최대 3회 재시도합니다.

| 상황 | 읽기 (`find*`, `count`, `aggregate`, `groupBy`) | 쓰기, 원시 쿼리 | `$transaction(callback)` |
|---|---|---|---|
| 서버에 닿지 못함 (`P1001`, `P2024`, `ECONNREFUSED` 등) | 재시도 | 재시도 | 콜백 시작 전이면 재시도 |
| 보낸 뒤 끊김 (`P1017`, `P1008`, `ECONNRESET` 등) | 재시도 | **재시도 안 함** | **재시도 안 함** |

두 번째 줄의 쓰기 오류는 서버에 이미 반영됐을 수 있습니다. 다시 보내려면 앱에서 유니크 키나 멱등 키로 먼저 확인하세요.

**트랜잭션 충돌 (`retryAttempts` 로 옵트인).** `$transaction(cb, { retryAttempts: 3 })` 은 롤백이 확정된 실패만 다시 실행합니다: 직렬화 실패와 데드락(`P2034`, SQLSTATE `40001`/`40P01`), 락 대기 초과(`55P03`), 트랜잭션 제한 시간 초과(`P2028`). 콜백이 던진 업무 에러는 문구에 "timeout" 이나 "connection" 이 있어도 다시 실행하지 않습니다.

#### 배열 `$transaction([...])`

`this.client.$transaction([this.client.user.create(...), this.client.post.create(...)])` 은 한 트랜잭션으로 실행됩니다. 쿼리는 `$transaction` 호출과 **같은 동기 구간에서** 만드세요. 만든 뒤 다른 `await` 를 거치면 쿼리가 먼저 단독으로 시작하고, `$transaction` 은 다시 실행하지 않고 오류를 냅니다. 중간에 `await` 가 필요하면 콜백 형태를 쓰세요.

#### `$batchOperation()` 의 실패 처리

묶음마다 따로 커밋하므로 전체가 하나의 트랜잭션은 아닙니다. 중간 묶음이 실패하면 앞 묶음은 이미 커밋돼 있고, 던져진 에러에 `completedCount`(커밋된 작업 수)와 `completedResults` 가 붙습니다. `batchSize` 는 1 이상의 정수여야 하며 아니면 `RangeError` 를 던집니다.

```typescript
try {
    await this.$batchOperation(operations, 50);
} catch (error) {
    const rest = operations.slice((error as { completedCount?: number }).completedCount ?? 0);
    // rest 만 다시 실행하거나 기록한다
}
```

#### 분산 트랜잭션 제약사항

`$runDistributedTransaction()` 메서드는 다중 DB 환경에서 수동 회귀(rollback) 구현을 위해 제공되지만, **실제 사용을 권장하지 않습니다**:

- **Prisma 제약**: Prisma의 강제적인 connection pool 관리로 인한 한계
- **신뢰성 부족**: 저수준 트랜잭션 관리가 불가능하여 신뢰 가능한 다중 DB 관리 불가
- **대안 권장**: 단일 DB 내 트랜잭션 또는 애플리케이션 레벨 보상 트랜잭션 사용 권장

## 주요 특징

1. **필수 구조 강제**: BaseRepository 제네릭과 getDatabaseName() 메서드로 타입 안전성 보장
2. **자동 타입 생성**: `*.repository.ts` 파일명이 camelCase로 변환되어 IDE에서 자동 완성
3. **코드 재사용**: BaseRepository를 통한 공통 기능 상속
4. **확장성**: 새로운 Repository를 쉽게 추가 가능
5. **의존성 주입**: Route 핸들러에서 `repo` 파라미터를 통한 Repository 접근

---

## 📖 문서 네비게이션

**◀️ 이전**: [🔌 의존성 주입 시스템](./04-injectable-system.md)  
**▶️ 다음**: [🔄 CRUD 라우터](./06-crud-router.md)



