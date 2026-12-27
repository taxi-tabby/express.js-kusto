import { RequestHandler } from '@lib/http/validation/requestHandler';

/**
 * `validateHandlerImplementation` — "선언했지만 구현하지 않은 상태 코드" 정적 스캔.
 *
 * 이 스캔은 `STRICT_STATUS_CODE_CHECK=true` 일 때 라우트 전체를 부팅 시점에 500
 * 미들웨어로 바꿔치기한다(`createHandler`). 즉 **오판 하나가 라우트 하나를 통째로
 * 죽인다** — 그런데 이 스위트가 생기기 전까지 이 함수에는 테스트가 하나도 없었다.
 *
 * 여기서 고정하는 것은 세 가지다:
 *   1. 리터럴이 있으면 통과한다(기존 동작).
 *   2. 리터럴이 없으면 잡는다(기존 동작 — 이 가드가 지키려는 것 자체).
 *   3. `__skipImplementationCheck` 로 뺀 코드는 건너뛰고, 그 **설정 수준 키 자신이
 *      상태 코드로 오인되지 않는다**(새로 추가된 경로).
 */
describe('validateHandlerImplementation — 선언한 상태 코드의 구현 스캔', () => {
    const scan = (response: any, handler: (...a: any[]) => any): string[] =>
        RequestHandler.validateHandlerImplementation(response, handler.toString());

    it('핸들러에 리터럴이 있으면 구현된 것으로 본다', () => {
        const found = scan({ 200: {}, 404: {} }, async (_req: any, res: any) => {
            res.status(404).json({ error: 'NOPE' });
        });
        expect(found).toEqual([]);
    });

    it('리터럴이 어디에도 없으면 누락으로 잡는다', () => {
        const found = scan({ 200: {}, 404: {} }, async () => ({ ok: true }));
        expect(found).toHaveLength(1);
        expect(found[0]).toContain('404');
    });

    it('throw new X(<리터럴>, ...) 도 구현으로 본다 — 거절을 던지는 핸들러', () => {
        // `HttpRejection`/도메인 거절을 던지는 라우트의 형태. `.status(409)` 리터럴은
        // 없지만 생성자 첫 인자에 코드가 있으므로 구현으로 본다.
        class Rejected extends Error {
            constructor(
                public status: number,
                message: string,
            ) {
                super(message);
            }
        }
        const found = scan({ 200: {}, 409: {} }, async () => {
            throw new Rejected(409, '이미 마감되었습니다');
        });
        expect(found).toEqual([]);
    });

    it('줄바꿈된 throw new HttpRejection(\\n 404, ...) 도 구현으로 본다 — Prettier 가 인자를 접은 형태', () => {
        // 소스 문자열을 직접 넘긴다 — 트랜스파일된 함수 본문은 줄바꿈을 보존한다는 보장이 없다.
        const source = [
            'async (req) => {',
            '    if (!req.params.id) {',
            '        throw new HttpRejection(',
            '            404,',
            "            'NOT_FOUND',",
            "            '대상을 찾을 수 없습니다',",
            '        );',
            '    }',
            '    return { ok: true };',
            '}',
        ].join('\n');
        expect(RequestHandler.validateHandlerImplementation({ 200: {}, 404: {} }, source)).toEqual(
            [],
        );
    });

    it('__skipImplementationCheck 에 적힌 코드는 건너뛴다', () => {
        const found = scan(
            { __skipImplementationCheck: [400, 404], 200: {}, 400: {}, 404: {} },
            async () => ({ ok: true }),
        );
        expect(found).toEqual([]);
    });

    it('__skipImplementationCheck 자신이 상태 코드로 오인되지 않는다', () => {
        // 숫자 키만 상태 코드다. 이 키가 코드로 취급되면 어떤 핸들러도 그것을
        // "구현" 할 수 없어 라우트가 항상 500 이 된다.
        const found = scan({ __skipImplementationCheck: [], 200: {} }, async () => ({ ok: true }));
        expect(found).toEqual([]);
    });

    it('건너뛰지 않은 코드는 목록이 있어도 여전히 잡는다', () => {
        const found = scan(
            { __skipImplementationCheck: [400], 200: {}, 400: {}, 404: {} },
            async () => ({ ok: true }),
        );
        expect(found).toHaveLength(1);
        expect(found[0]).toContain('404');
    });

    it.each([
        ['삼항', 'res.status(ok ? 200 : 409).json({})'],
        ['호출이 든 삼항', 'res.status(isTaken(find(id)) ? 200 : 409).json({})'],
        ['줄바꿈', 'res.status(\n  ok\n    ? 200\n    : 409,\n)'],
        ['sendStatus', 'res.sendStatus(ok ? 204 : 409)'],
        ['statusCode 대입', 'res.statusCode = ok ? 200 : 409;'],
        ['줄 끝의 연산자', 'res.statusCode =\n  ok ?\n  200 :\n  409;'],
        ['변수에 담은 상태', 'const status = ok ? 200 : 409; res.status(status)'],
        ['거절의 첫 인자', "throw new HttpRejection(\n  taken ? 422 : 409,\n  'X',\n  'x',\n)"],
        ['줄바꿈된 대입', 'res.statusCode = ok\n  ? 200\n  : 409;'],
    ])('조건식 안의 리터럴도 구현으로 본다: %s', (_label, body) => {
        const source = `async (req, res) => { ${body} }`;
        expect(RequestHandler.validateHandlerImplementation({ 200: {}, 409: {} }, source)).toEqual(
            [],
        );
    });

    it.each([
        ['비교하는 수', 'res.status(count > 409 ? 200 : 404)'],
        ['계산하는 수', 'res.statusCode = ok ? 200 : base - 409;'],
        ['다른 객체의 status()', 'order.status(seat, 409)'],
        ['다른 수의 일부', 'res.status(ok ? 200 : 4090)'],
        ['status 밖의 수', 'res.status(ok ? 200 : 404).json({ seats: seats - 409 })'],
    ])('상태 코드가 아닌 수는 구현으로 보지 않는다: %s', (_label, body) => {
        const source = `async (req, res) => { ${body} }`;
        expect(
            RequestHandler.validateHandlerImplementation({ 200: {}, 409: {} }, source),
        ).toHaveLength(1);
    });

    it.each([
        ['줄 끝마다 연산자', `status = ${'? \n'.repeat(500)}`],
        ['괄호 더미', `res.status(${'(()())'.repeat(500)}(`],
    ])('코드가 없는 긴 식에서 멈추지 않는다: %s', (_label, body) => {
        const startedAt = Date.now();
        RequestHandler.validateHandlerImplementation({ 200: {}, 409: {} }, body);
        expect(Date.now() - startedAt).toBeLessThan(1000);
    });

    describe('STRICT_STATUS_CODE_CHECK=true 에서 createHandler', () => {
        const saved = process.env.STRICT_STATUS_CODE_CHECK;
        beforeEach(() => {
            process.env.STRICT_STATUS_CODE_CHECK = 'true';
        });
        afterEach(() => {
            if (saved === undefined) delete process.env.STRICT_STATUS_CODE_CHECK;
            else process.env.STRICT_STATUS_CODE_CHECK = saved;
        });

        it('__skipImplementationCheck: [409] 인 라우트는 500 미들웨어로 바뀌지 않는다', () => {
            const response = { 200: {}, 409: {}, __skipImplementationCheck: [409] as const };
            const middlewares = RequestHandler.createHandler({ response }, async () => ({
                ok: true,
            }));
            // 정상 경로: 요청 검증 없음 → 실제 핸들러 하나. 500 미들웨어는 2-arg(req,res)다.
            expect(middlewares).toHaveLength(1);
            expect(middlewares[0].length).toBe(3);
        });

        it('대조군: 목록이 없으면 같은 라우트가 500 미들웨어로 바뀐다', () => {
            const middlewares = RequestHandler.createHandler(
                { response: { 200: {}, 409: {} } },
                async () => ({ ok: true }),
            );
            expect(middlewares).toHaveLength(1);
            expect(middlewares[0].length).toBe(2);
        });

        it('development 가 아니면 소스 파일 경로를 응답에 싣지 않는다', () => {
            const savedEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = 'staging';
            try {
                const [middleware] = RequestHandler.createHandler(
                    {
                        response: { 200: {}, 409: {} },
                        sourceInfo: { filePath: 'D:/srv/app/route.ts', lineNumber: 3 } as any,
                    },
                    async () => ({ ok: true }),
                );
                let body: unknown;
                const res: any = { status: () => res, json: (value: unknown) => (body = value) };
                (middleware as any)({}, res);
                expect(JSON.stringify(body)).toContain('"success":false');
                // 본문 전체를 뒤지면 timestamp 의 밀리초(409)에 걸린다.
                expect((body as any).error).toEqual({ message: 'Internal server error' });
            } finally {
                process.env.NODE_ENV = savedEnv;
            }
        });
    });
});
