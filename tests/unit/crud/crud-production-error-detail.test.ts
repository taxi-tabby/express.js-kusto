// 운영에서 CRUD 가 **직접 지은** 4xx 문장(페이지네이션 누락, 잘못된 필터, ID 불일치, not found …)은
// `errors[0].detail` 에 그대로 남는다 — 클라이언트가 무엇을 고쳐야 하는지 알려 주는 공개 문장이다.
// 판별은 명시적 표식(`CrudClientError`)으로만 한다 — 순수 `Error` 나 duck-typed `statusCode` 는 가린다.
// 반면 Prisma/라이브러리 예외에서 온 4xx(P2002 → 409, PrismaClientValidationError → 400)와 모든 5xx 는
// 운영에서 고정 문장으로 가린다. 전역 에러 핸들러를 지나는 라이브러리 4xx(잘못된 JSON 본문)도 가린다.
import express from 'express';
import request from 'supertest';

jest.mock('@lib/data/database/prismaManager', () => {
    const manager = { getWrap: () => ({}), getFieldTypeMap: () => null };
    return { prismaManager: manager, PrismaManager: { getInstance: () => manager } };
});

jest.mock('@lib/data/di/dependencyInjector', () => {
    const injector = {
        getInjectedModules: () => ({}),
        getInjectedMiddlewares: () => ({}),
        getInjectedMiddleware: () => undefined,
    };
    return { DependencyInjector: { getInstance: () => injector } };
});
jest.mock('@lib/data/database/repositoryManager', () => ({
    repositoryManager: { getRepository: () => undefined, getAllRepositories: () => ({}) },
}));
jest.mock('@lib/data/di/kustoManager', () => ({ kustoManager: {} }));

import { assertPagination } from '@lib/crud/crudRouteBuilder';
import { formatCrudError, sendCrudError } from '@lib/crud/crudErrorResponse';
import { assertResource } from '@lib/crud/crudWrites';
import { CrudQueryParser } from '@lib/crud/crudHelpers';
import { CrudClientError } from '@lib/crud/crudClientError';
import { globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';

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

function thrownBy(run: () => unknown): unknown {
    try {
        run();
    } catch (error) {
        return error;
    }
    throw new Error('expected an error');
}

const req = { path: '/items', method: 'GET', query: {} } as any;

/** Prisma 가 던지는 예외 클래스를 흉내 낸다 — `ErrorFormatter` 는 생성자 이름으로 판별한다. */
class PrismaClientKnownRequestError extends Error {
    constructor(
        message: string,
        public code: string,
        public meta?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'PrismaClientKnownRequestError';
    }
}
class PrismaClientValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'PrismaClientValidationError';
    }
}

describe('운영의 CRUD 4xx — 프레임워크가 지은 문장은 유지한다', () => {
    const before = process.env.NODE_ENV;
    beforeEach(() => {
        process.env.NODE_ENV = 'production';
    });
    afterEach(() => {
        process.env.NODE_ENV = before;
    });

    it('page[size] 누락은 그 문장 그대로 — 내부 meta 는 여전히 없다', () => {
        const { res, out } = fakeRes();
        sendCrudError(
            res,
            thrownBy(() => assertPagination({ number: 1 }, 1000)),
            req,
        );
        expect(out.status).toBe(400);
        const e = out.body.errors[0];
        expect(e.detail).toBe('page[size] parameter is required and must be greater than 0');
        expect(e.code).toBe('INVALID_PAGE_SIZE');
        expect(Object.keys(e.meta)).toEqual(['timestamp']);
        expect(out.body.jsonapi).toEqual({ version: '1.1' });
    });

    it('페이지네이션 미지정도 그 문장 그대로', () => {
        const { res, out } = fakeRes();
        sendCrudError(
            res,
            thrownBy(() => assertPagination(undefined, 1000)),
            req,
        );
        expect(out.body.errors[0].detail).toMatch(/^Pagination is required/);
    });

    it('리소스 id 와 URL id 불일치는 그 문장 그대로', () => {
        const { res, out } = fakeRes();
        const resource = { type: 'items', id: 'a', attributes: {} };
        sendCrudError(
            res,
            thrownBy(() => assertResource(resource, 'b')),
            req,
        );
        expect(out.status).toBe(400);
        expect(out.body.errors[0].detail).toBe('Resource id "a" does not match URL id "b"');
    });

    it('CrudQueryParser 가 지은 잘못된 필터(INVALID_FILTER → 400)는 그 문장 그대로', () => {
        const { res, out } = fakeRes();
        const err = (CrudQueryParser as any).invalidFilterError('age', 'gt');
        sendCrudError(res, err, req);
        expect(out.status).toBe(400);
        expect(out.body.errors[0].detail).toBe(
            'Invalid filter value for field "age" (operator "gt"): value failed validation',
        );
        expect(out.body.errors[0].code).toBe('INVALID_FILTER');
    });

    it('include 정책 위반(INCLUDE_NOT_ALLOWED → 400)은 그 문장 그대로', () => {
        let thrown: unknown;
        try {
            CrudQueryParser.validateIncludes(['secret'], { allowed: ['author'] });
        } catch (e) {
            thrown = e;
        }
        const { res, out } = fakeRes();
        sendCrudError(res, thrown, req);
        expect(out.status).toBe(400);
        expect(out.body.errors[0].detail).toBe('Include path not allowed: "secret"');
    });

    it('statusCode 만 단 순수 Error(예: 사용자 훅)는 모양이 같아도 가린다 — 명시적 표식만 인정한다', () => {
        const { res, out } = fakeRes();
        const err: any = new Error('internal host db-1:5432 unreachable');
        err.statusCode = 400;
        sendCrudError(res, err, req);
        expect(out.status).toBe(400);
        expect(out.body.errors[0].detail).toBe('Bad Request');
        expect(JSON.stringify(out.body)).not.toMatch(/db-1|5432|unreachable/);
    });

    it('statusCode 없는 순수 Error 가 CRUD 4xx 경로(관계 처리 422)에 닿아도 가린다', () => {
        const err = new Error('relation lookup failed on host db-1:5432');
        const body = formatCrudError(err, 'INVALID_RELATIONSHIP', 422, '/items');
        expect(body.errors[0].detail).toBe('Unprocessable Entity');
        expect(JSON.stringify(body)).not.toMatch(/db-1|5432/);
    });

    it('대조군: 같은 422 경로라도 CRUD 가 지은 관계 오류(CrudClientError)는 문장을 남긴다', () => {
        const err = new CrudClientError(
            'Invalid relationship data: missing id in author',
            422,
            'INVALID_RELATIONSHIP',
        );
        const body = formatCrudError(err, 'INVALID_RELATIONSHIP', 422, '/items');
        expect(body.errors[0].detail).toBe('Invalid relationship data: missing id in author');
    });

    it('Prisma 예외에서 온 4xx(P2002 → 409)는 가린다 — 제약/필드 이름이 문장에 있다', () => {
        const { res, out } = fakeRes();
        sendCrudError(
            res,
            new PrismaClientKnownRequestError(
                'Unique constraint failed on the fields: (`email`)',
                'P2002',
                { target: ['email'] },
            ),
            req,
        );
        expect(out.status).toBe(409);
        expect(out.body.errors[0].detail).toBe('Conflict');
        expect(JSON.stringify(out.body)).not.toMatch(/email|Unique constraint|P2002/);
    });

    it('PrismaClientValidationError(→ 400)도 가린다 — 스키마 구조가 문장에 있다', () => {
        const { res, out } = fakeRes();
        sendCrudError(
            res,
            new PrismaClientValidationError('Unknown argument `secretColumn`. Available options …'),
            req,
        );
        expect(out.status).toBe(400);
        expect(out.body.errors[0].detail).toBe('Bad Request');
        expect(JSON.stringify(out.body)).not.toMatch(/secretColumn|Unknown argument/);
    });

    it('CRUD 의 5xx 는 프레임워크가 지은 문장이어도 가린다', () => {
        const { res, out } = fakeRes();
        const err: any = new Error('Hook execution failed: tenant lookup returned null');
        err.statusCode = 500;
        sendCrudError(res, err, req);
        expect(out.status).toBe(500);
        expect(out.body.errors[0].detail).toBe('Internal server error');
    });
});

describe('운영의 전역 에러 핸들러 — 라이브러리 4xx 는 여전히 가린다', () => {
    const before = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = before;
    });

    it('잘못된 JSON 본문(body-parser)은 Bad Request', async () => {
        process.env.NODE_ENV = 'production';
        const app = express();
        app.use(express.json());
        app.post('/x', (_req, res) => {
            res.json({ ok: true });
        });
        app.use(globalErrorMiddleware);
        const res = await request(app)
            .post('/x')
            .set('Content-Type', 'application/json')
            .send('{"a": }');
        expect(res.status).toBe(400);
        expect(res.body.errors[0].detail).toBe('Bad Request');
        expect(res.text).not.toMatch(/Unexpected token|JSON at position|SyntaxError/);
    });
});

describe('운영의 CRUD 훅 — HttpRejection 은 그 상태·코드·문장으로 응답한다', () => {
    const before = process.env.NODE_ENV;
    afterEach(() => {
        process.env.NODE_ENV = before;
    });

    it('beforeCreate 가 HttpRejection(409) 을 던지면 409 + 그 문장 (500 으로 가려지지 않는다)', async () => {
        process.env.NODE_ENV = 'production';
        const { ExpressRouter } = require('@lib/http/routing/expressRouter');
        const { HttpRejection } = require('@lib/http/errors/httpRejection');
        const app = express();
        app.use(express.json({ type: ['application/json', 'application/vnd.api+json'] }));
        const router = new ExpressRouter();
        router.CRUD('default', 'item', {
            only: ['create'],
            allowedAttributes: ['name'],
            serialize: 'all',
            hooks: {
                beforeCreate: async () => {
                    throw new HttpRejection(409, 'ITEM_CLOSED', 'This item is closed');
                },
            },
        });
        app.use('/items', router.build());
        app.use(globalErrorMiddleware);

        const res = await request(app)
            .post('/items')
            .set('Content-Type', 'application/vnd.api+json')
            .send({ data: { type: 'item', attributes: { name: 'a' } } });
        expect(res.status).toBe(409);
        expect(res.body.errors[0].status).toBe('409');
        expect(res.body.errors[0].code).toBe('ITEM_CLOSED');
        expect(res.body.errors[0].detail).toBe('This item is closed');
    });

    it('sendCrudError: HttpRejection 5xx 는 상태는 유지하되 문장은 가린다', () => {
        const { HttpRejection } = require('@lib/http/errors/httpRejection');
        process.env.NODE_ENV = 'production';
        const { res, out } = fakeRes();
        sendCrudError(res, new HttpRejection(503, 'UPSTREAM_DOWN', 'db-1 down'), req);
        expect(out.status).toBe(503);
        expect(out.body.errors[0].code).toBe('UPSTREAM_DOWN');
        expect(out.body.errors[0].detail).toBe('Internal server error');
    });
});
