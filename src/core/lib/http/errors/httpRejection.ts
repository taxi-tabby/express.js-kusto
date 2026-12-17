import { isHttpErrorStatus } from '@lib/http/errors/errorCodes';

/**
 * 핸들러가 던지는 "의도된 HTTP 거절" — 상태 코드와 기계가 읽는 코드, 사람이 읽는 메시지를
 * 하나로 묶어 던진다.
 *
 * ── 왜 필요한가 ──────────────────────────────────────────────────────────────
 *
 * `*_VALIDATED` 채택 이후 핸들러는 성공을 `return` 하고 `createHandler` 가 `sendSuccess` 로
 * 감싼다. 그런데 실패 쪽은 그 대칭을 못 받았다: `createHandler` 의 catch 는 어떤 예외든
 * `sendError(res, 500, message)` 로 하드코딩해 500 으로만 답했고(`requestHandler.ts`),
 * `sendError` 의 봉투는 `{ success:false, error:{ message }, timestamp }` 라 기계가 읽는
 * 코드를 실을 자리가 없었다. 그래서 400/404 같은 "사용자 잘못" 거절은 프레임워크의 자동
 * 경로에 맡기지 못하고 라우트마다 `res.status(...).json({error, message})` 를 손으로
 * 썼다 — 성공은 봉투, 실패는 봉투 밖. `HttpRejection` 은 그 비대칭을 없앤다: 핸들러가
 * `throw new HttpRejection(status, code, message)` 하면 `createHandler` 가 그것을 알아보고
 * `status` 로 응답하며 `sendError` 의 `code`/`message` 필드에 그대로 싣는다.
 *
 * ── 프로덕션 메시지 새니타이즈와의 구분 ──────────────────────────────────────
 *
 * `createHandler` 의 catch 는 일반 예외(버그·인프라 오류)의 메시지를 프로덕션에서
 * `'Internal server error'` 로 치환한다 — 스택/내부 문구가 새어나가지 않게 하려는
 * 것이다. `HttpRejection` 의 메시지는 애초에 **사용자에게 보여주려고** 라우트가 지은
 * 문장이라 이미 안전하다 — 그래서 `createHandler` 는 `error instanceof HttpRejection` 을
 * 그 새니타이즈 분기보다 먼저 검사해 별도 경로로 처리하고, 새니타이즈를 절대 거치지
 * 않는다(§createHandler 참조).
 *
 * ── 어느 tier 에 두는가 ───────────────────────────────────────────────────────
 *
 * `errors/` — 이 tier 는 순수 leaf(errorCodes)이거나 leaf 에만 의존하는 어댑터
 * (errorFormatter/errorHandler)들의 집이고, `validation` tier 는 지금까지 `errors` tier를
 * 참조하지 않았지만 그 반대(errors → validation)는 원래도 없었다 — `errors` 는 여전히
 * 자기 tier 안에서 의존성이 닫혀 있으므로(다른 tier를 참조하지 않는다) `validation` 이
 * 이 파일 하나를 참조하는 것은 기존 "routing/proxy/errors → errors" 바깥 참조 패턴을
 * `validation → errors` 로 한 겹 넓히는 것뿐, 역방향 엣지를 만들지 않는다.
 */
export class HttpRejection extends Error {
    /** 이 거절이 응답해야 하는 HTTP 상태 코드. */
    readonly status: number;
    /** 기계가 분기하는 코드 — 클라이언트/테스트가 `error.code` 로 읽는다. */
    readonly code: string;
    /**
     * 거절에 딸리는 **구조화된 계약 정보**. `error` 객체에 그대로 병합되어 나간다.
     *
     * ── `sendError` 의 `details` 와 다른 자리다 ──────────────────────────────
     *
     * `sendError(res, status, message, code, details)` 의 `details` 는 **개발 모드에서만**
     * 응답에 실린다(`isDevelopment && details`) — 스택 같은 진단 부스러기를 위한 자리이고,
     * 프로덕션에서 사라지는 것이 옳다.
     *
     * 이 필드는 반대다. "어느 입력이 틀렸는가"(`{ field: 'email' }`) 같은 값은
     * 화면이 그것을 읽어 해당 입력란을 짚어 주는 **제품 계약**이라, 프로덕션에서 사라지면
     * 기능이 조용히 망가진다. 그래서 환경과 무관하게 나간다.
     *
     * 안전한 이유는 `message` 가 안전한 이유와 같다 — 라우트가 사용자에게 보여주려고
     * 지은 값이다. 내부 식별자나 스택을 여기 담지 않는 것은 호출부의 책임이다.
     */
    readonly details?: Readonly<Record<string, unknown>>;

    constructor(
        status: number,
        code: string,
        message: string,
        details?: Readonly<Record<string, unknown>>,
    ) {
        // **거절은 에러 상태(400–599 정수)만 갖는다.** 다른 값은 라우트 코드의 버그라 만드는
        // 자리에서 TypeError 로 드러낸다 — 응답 시점에 500 으로 조용히 바꾸면 라우트가 지은
        // 사용자 문장이 엉뚱한 상태로 나간다. (TypeError 는 일반 예외라 createHandler/전역 에러
        // 핸들러가 500 + Error 로그로 답하므로 원인이 로그에 남는다. Express 5 의 res.status() 가
        // 범위 밖 값에 던지는 것도 이 검증이 앞에서 막는다.)
        if (!isHttpErrorStatus(status)) {
            throw new TypeError(
                `HttpRejection status must be an integer in 400-599, got ${String(status)}`,
            );
        }
        super(message);
        this.name = 'HttpRejection';
        this.status = status;
        this.code = code;
        if (details !== undefined) this.details = details;
        // Error 를 extends 할 때 target=ES5 트랜스파일 환경에서 instanceof 가 깨지는 것을
        // 막는 표준 처방.
        Object.setPrototypeOf(this, HttpRejection.prototype);
    }
}

/**
 * 거절 하나를 응답 본문으로 만든다. **거절의 봉투 모양이 사는 유일한 자리다.**
 *
 * 두 경로가 이것을 쓴다:
 *
 *   `RequestHandler.createHandler` 의 catch — `*_VALIDATED` 라우트가 던진 거절
 *   `globalErrorMiddleware`               — 동사 메서드(`wrapHandler`) 라우트가 던진 거절
 *
 * 같은 `throw new HttpRejection(...)` 이 등록 방식에 따라 다른 모양으로 답하면, 화면은
 * 라우트마다 다른 파싱을 해야 한다. 그 모양을 여기 한 번만 적어 두 경로가 갈라질 수
 * 없게 한다.
 *
 * `res` 를 받지 않는다 — 이 파일은 errors tier 의 leaf 이고, 그 성질을 지키는 것이
 * `validation` 과 `routing` 둘 다 여기에 의존할 수 있는 이유다.
 */
export function rejectionToBody(rejection: HttpRejection): {
    success: false;
    error: Record<string, unknown>;
    timestamp: string;
} {
    return {
        success: false,
        error: {
            message: rejection.message,
            code: rejection.code,
            ...(rejection.details ?? {}),
        },
        timestamp: new Date().toISOString(),
    };
}
