import { RequestHandler } from '@lib/http/validation/requestHandler';

/**
 * 0.2.9 에서 `sendError` 의 4번째 인자가 `details` → `code` 로 바뀌었다.
 * 0.2.8 식 호출 `sendError(res, 500, 'x', err)` 가 에러 객체를 `error.code` 로 모든
 * 환경에 흘리지 않도록, 문자열이 아닌 4번째 인자는 예전처럼 개발 전용 `details` 로 취급한다.
 */
describe('sendError — 0.2.8 식 4번째 인자(details) 호환', () => {
    function capture() {
        const sent: { status?: number; body?: any } = {};
        const res: any = {
            status(c: number) {
                sent.status = c;
                return this;
            },
            json(b: any) {
                sent.body = b;
                return this;
            },
        };
        return { res, sent };
    }

    function prismaLike() {
        const err: any = new Error('Invalid `prisma.user.create()` invocation');
        err.code = 'P2002';
        err.meta = { target: ['email'] };
        err.clientVersion = '6.0.0';
        return err;
    }

    const saved = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = saved;
    });

    it('운영: 에러 객체를 4번째로 넘겨도 code/meta/clientVersion 이 응답에 없다', () => {
        process.env.NODE_ENV = 'production';
        const { res, sent } = capture();
        RequestHandler.sendError(res, 500, 'Internal server error', prismaLike());
        expect(sent.status).toBe(500);
        expect(sent.body.error).toEqual({ message: 'Internal server error' });
        expect(JSON.stringify(sent.body)).not.toMatch(/meta|clientVersion|P2002|email/);
    });

    it('NODE_ENV 가 development 가 아니면(예: staging) details 는 빠진다 — 실패 시 닫힘', () => {
        process.env.NODE_ENV = 'staging';
        const { res, sent } = capture();
        RequestHandler.sendError(res, 400, 'bad', 'BAD', { field: 'x' });
        expect(sent.body.error).toEqual({ message: 'bad', code: 'BAD' });
    });

    it('개발: 문자열 아닌 4번째 인자는 details 로 실리고 code 는 없다', () => {
        process.env.NODE_ENV = 'development';
        const { res, sent } = capture();
        RequestHandler.sendError(res, 400, 'bad', { field: 'x' } as any);
        expect(sent.body.error.code).toBeUndefined();
        expect(sent.body.error.details).toEqual({ field: 'x' });
    });

    it('문자열 code 는 그대로 실린다', () => {
        process.env.NODE_ENV = 'production';
        const { res, sent } = capture();
        RequestHandler.sendError(res, 409, 'dup', 'DUPLICATE');
        expect(sent.body.error).toEqual({ message: 'dup', code: 'DUPLICATE' });
    });
});
