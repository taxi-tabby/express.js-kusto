// 운영의 오류 응답에 내부가 실리지 않는다(2026-11-13 보안 검토). 있을 수 없는 날짜가 raw query 에 들어가자 500 본문에 DB · ORM 의 문장
// (SQLSTATE), 오류 종류(PrismaClientKnownRequestError), 매핑된 코드(DATABASE_ERROR), Prisma meta(table · model), 실행 환경이 실려 나갔다.
// 동사 메서드 라우트의 예외가 지나는 `globalErrorMiddleware` 를 실제 express 로 지나게 해서, 운영과 개발의 본문을 함께 잰다.
import express from 'express';
import request from 'supertest';

jest.mock('@lib/data/database/prismaManager', () => {
    const manager = { getWrap: () => ({}) };
    return { prismaManager: manager, PrismaManager: { getInstance: () => manager } };
});

import { globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';
import { ErrorHandler, ErrorResponseFormat } from '@lib/http/errors/errorHandler';

/** Prisma 의 raw query 실패를 흉내 낸 예외. */
function prismaLike(): Error {
    const e = new Error(
        'Invalid `prisma.$queryRawUnsafe()` invocation:\n\nRaw query failed. Code: `22008`. Message: `date/time field value out of range: "0000-01-01"`',
    );
    e.name = 'PrismaClientKnownRequestError';
    Object.assign(e, {
        code: 'P2010',
        meta: { code: '22008', table: 'order_item', model: 'OrderItem', target: ['customer_id'] },
    });
    return e;
}

function appThrowing(err: Error & { status?: number }) {
    const app = express();
    app.get('/x', () => {
        throw err;
    });
    app.use(globalErrorMiddleware);
    return app;
}

const LEAKS =
    /22008|SQLSTATE|Raw query|prisma|Prisma|out of range|order_item|OrderItem|customer_id|DATABASE_ERROR|P2010|environment|errorType|originalError|stack/;

describe('운영의 오류 응답', () => {
    const before = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = before;
    });

    it('5xx 는 고정 문장과 id 뿐 — DB · ORM 문장, 오류 종류, 스키마 이름, 실행 환경이 없다', async () => {
        process.env.NODE_ENV = 'production';
        const res = await request(appThrowing(prismaLike())).get('/x');
        expect(res.status).toBe(500);
        expect(res.text).not.toMatch(LEAKS);
        const e = res.body.errors[0];
        expect(e.detail).toBe('Internal server error');
        expect(e.id).toMatch(/^error_/);
        expect(Object.keys(e.meta)).toEqual(['timestamp']);
        // 화면이 분기에 쓰는 공개 코드는 남는다.
        expect(e.code).toBe('INTERNAL_ERROR');
    });

    it('4xx 도 라이브러리 문장(JSON 파싱 오류 등) 대신 상태의 고정 문장 — meta 에 내부가 없다', async () => {
        process.env.NODE_ENV = 'production';
        const err = Object.assign(new SyntaxError('Unexpected token } in JSON at position 10'), {
            status: 400,
        });
        const res = await request(appThrowing(err)).get('/x');
        expect(res.status).toBe(400);
        expect(res.body.errors[0].detail).toBe('Bad Request');
        expect(Object.keys(res.body.errors[0].meta)).toEqual(['timestamp']);
        expect(res.text).not.toMatch(
            /SyntaxError|Unexpected token|JSON at position|environment|errorType/,
        );
    });

    it('운영 본문에는 서버 패키지 이름 · 판(jsonapi.meta.implementation)도 없다', async () => {
        process.env.NODE_ENV = 'production';
        const res = await request(appThrowing(prismaLike())).get('/x');
        expect(res.body.jsonapi).toEqual({ version: '1.1' });
    });

    it('개발에서는 원인을 그대로 보여 준다', async () => {
        process.env.NODE_ENV = 'development';
        const res = await request(appThrowing(prismaLike())).get('/x');
        expect(res.status).toBe(500);
        expect(res.body.errors[0].detail).toContain('22008');
        expect(res.body.errors[0].meta).toMatchObject({
            errorType: 'PrismaClientKnownRequestError',
            environment: 'development',
        });
    });

    it('CRUD 형식도 운영에서는 5xx 문장과 스키마 이름(details)을 싣지 않는다', () => {
        const body = ErrorHandler.handleError(prismaLike(), {
            format: ErrorResponseFormat.CRUD,
            context: { status: 500 },
            security: { isDevelopment: false },
        });
        expect(JSON.stringify(body)).not.toMatch(
            /22008|order_item|OrderItem|customer_id|Raw query/,
        );
        expect(body.error.message).toBe('Internal server error');
        expect(body.error.details).toBeUndefined();
    });
});

describe('운영의 *_VALIDATED 성공 경로 500', () => {
    const before = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = before;
    });

    function fakeRes() {
        const out: { status?: number; body?: any } = {};
        const res: any = {
            status(c: number) {
                out.status = c;
                return res;
            },
            json(b: any) {
                out.body = b;
                return res;
            },
        };
        return { res, out };
    }

    it('응답 설정에 없는 상태 코드는 고정 문장 — 응답 설정 · 검증 계층의 이름을 내지 않는다', () => {
        const { RequestHandler } = require('@lib/http/validation/requestHandler');
        process.env.NODE_ENV = 'production';
        const { res, out } = fakeRes();
        RequestHandler.sendSuccess(res, { ok: true }, 409, undefined, {
            200: { ok: { type: 'boolean', required: true } },
        });
        expect(out.status).toBe(500);
        expect(out.body.error.message).toBe('Internal server error');

        process.env.NODE_ENV = 'development';
        const dev = fakeRes();
        RequestHandler.sendSuccess(dev.res, { ok: true }, 409, undefined, {
            200: { ok: { type: 'boolean', required: true } },
        });
        expect(dev.out.body.error.message).toContain('not defined in response config');
    });
});
