/**
 * 부팅 로더(리포지토리 · injectable 모듈 · 미들웨어 · 라우트)가 항목을 싣지 못했다는 실패.
 *
 * `'route'` 는 라우트 로더(`@lib/http/routing/loadRoutes_V6_Clean`)가 쓴다: `name` 은 실패한
 * `route.ts` · 폴더 `middleware.ts` 의 경로(빌드 모드에서는 라우트 맵 import 의 원인 모듈 또는
 * `.kusto/generated/routes-map`)다. http 가 data 를 가리키는 방향이라 의존 방향을 어기지 않는다.
 *
 * 로더는 항목 하나가 실패해도 **나머지를 끝까지 싣고** 실패를 모은 뒤, 하나라도 있으면 이것을
 * `initialize()` 밖으로 던진다. `Core.initialize()` 가 그대로 다시 던지고, `src/index.ts` 의
 * `main().catch` 가 `BOOT REFUSED` 로 찍고 `exit(1)` 한다.
 *
 * 전까지 로더는 항목별 예외를 `log.Error` 로만 남기고 부팅을 계속했다. 그러면 그 항목을 쓰는
 * 라우트만 요청 시점에 500 을 낸다 — 예컨대 TypeScript 컴파일에 실패한 모듈이 조용히 건너뛰어진
 * 채 서버가 떠서, 그 모듈을 쓰는 라우트가 전부 500 을 냈다.
 *
 * `Error` 를 상속한다(`AggregateError` 가 아니다) — tsconfig 의 `lib` 이 es6 라 그 타입이 없다.
 * 원인 예외들은 `failures[].error` 에 있다.
 *
 * 끝까지 싣고 모아서 던지는 이유: 첫 실패에서 멈추면 깨진 항목이 여럿일 때 한 번에 하나씩만
 * 보인다. 고치고 다시 띄우는 왕복을 항목 수만큼 하게 된다.
 */
export type BootFailureStage = 'repository' | 'module' | 'middleware' | 'route';

export interface BootFailureItem {
    stage: BootFailureStage;
    name: string;
    error: unknown;
}

export class BootFailure extends Error {
    public readonly failures: readonly BootFailureItem[];

    constructor(failures: readonly BootFailureItem[]) {
        super(
            `boot loaders failed to load ${failures.length} item(s): ${failures
                .map((f) => `${f.stage} ${f.name} (${firstLine(f.error)})`)
                .join('; ')}`,
        );
        this.name = 'BootFailure';
        this.failures = failures;
        Object.setPrototypeOf(this, BootFailure.prototype);
    }
}

/** 예외 메시지의 첫 줄. ts-node 컴파일 실패는 메시지가 수십 줄이라 목록이 읽히지 않는다. */
function firstLine(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    // split 은 항상 요소 하나 이상을 돌려준다 — ?? '' 는 타입 좁히기용.
    return (message.split(/\r?\n/, 1)[0] ?? '').trim().slice(0, 200);
}
