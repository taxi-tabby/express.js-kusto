import { RequestHandler } from '@lib/http/validation/requestHandler';
import { HttpRejection } from '@lib/http/errors/httpRejection';

/**
 * `HttpRejection.details` — 거절에 딸리는 **제품 계약** 정보.
 *
 * `sendError` 의 `details` 는 개발 모드에서만 실리지만, 이쪽은 환경과 무관하게 나가야
 * 한다: 화면이 `field` 를 읽어 틀린 입력란을 짚어 주는 동작이 프로덕션에서만 조용히
 * 망가지면, 그 회귀는 배포된 뒤에야 드러난다.
 */
describe('HttpRejection.details — 환경과 무관하게 나간다', () => {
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

    const saved = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = saved;
    });

    it('details 가 error 객체에 병합된다', () => {
        const { res, sent } = capture();
        RequestHandler.sendRejection(
            res,
            new HttpRejection(400, 'BAD_VALUE', '값이 올바르지 않습니다', {
                field: 'colorTemperature',
            }),
        );

        expect(sent.status).toBe(400);
        expect(sent.body.success).toBe(false);
        expect(sent.body.error.code).toBe('BAD_VALUE');
        expect(sent.body.error.message).toBe('값이 올바르지 않습니다');
        expect(sent.body.error.field).toBe('colorTemperature');
    });

    it('프로덕션에서도 사라지지 않는다 — `sendError` 의 details 와 갈라 둔 이유다', () => {
        process.env.NODE_ENV = 'production';
        const { res, sent } = capture();
        RequestHandler.sendRejection(
            res,
            new HttpRejection(400, 'BAD_VALUE', '값이 올바르지 않습니다', { field: 'latitude' }),
        );
        expect(sent.body.error.field).toBe('latitude');
    });

    it('대조군: sendError 의 details 는 프로덕션에서 빠진다', () => {
        process.env.NODE_ENV = 'production';
        const { res, sent } = capture();
        RequestHandler.sendError(res, 400, '값이 올바르지 않습니다', 'BAD_VALUE', {
            field: 'latitude',
        });
        expect(sent.body.error.details).toBeUndefined();
    });

    it('details 가 없으면 error 는 code·message 뿐이다', () => {
        const { res, sent } = capture();
        RequestHandler.sendRejection(
            res,
            new HttpRejection(409, 'NOT_OPEN', '이미 마감되었습니다'),
        );
        expect(Object.keys(sent.body.error).sort()).toEqual(['code', 'message']);
    });
});
