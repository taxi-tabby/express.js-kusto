import { Readable } from 'node:stream';
import express from 'express';
import multer from 'multer';
import request from 'supertest';
import { DependencyInjector } from '@lib/data/di/dependencyInjector';
import { ExpressRouter } from '@lib/http/routing/expressRouter';
import { injectedMiddleware } from '@lib/http/routing/middlewareHelpers';
import { globalErrorMiddleware } from '@lib/http/routing/frameworkMiddleware';
import { log } from '@ext/winston';

const di = DependencyInjector.getInstance() as any;
beforeAll(() => {
    di.initialized = true;
    di.modules = {};
});
afterEach(() => {
    di.middlewares = {};
    jest.restoreAllMocks();
});

/** 라우터 하나를 전역 에러 처리기와 함께 띄운다. */
function serve(build: (router: any) => void) {
    const router = new ExpressRouter({ withScope: 'route' });
    build(router);
    const app = express();
    app.use(express.json());
    app.use(router.build());
    app.use(globalErrorMiddleware);
    return request(app);
}
const open = (_req: any, res: any) => void res.json({ opened: true });

describe('이유 없이 거절한 가드', () => {
    const reasons: Array<[string, unknown]> = [
        ['undefined', undefined],
        ['null', null],
        ['0', 0],
        ["'route'", 'route'],
        ["'router'", 'router'],
    ];
    const shapes: Array<[string, (reason: unknown) => any]> = [
        ['동기 가드', (r) => () => { throw r; }], // prettier-ignore
        ['async 가드', (r) => async () => { throw r; }], // prettier-ignore
        ['주입형 가드', (r) => injectedMiddleware(async () => { throw r; })], // prettier-ignore
    ];
    for (const [shape, make] of shapes) {
        it.each(reasons)(
            `${shape}가 %s 를 던져도 핸들러가 열리지 않는다`,
            async (_name, reason) => {
                di.middlewares = { guard: make(reason) };
                const res = await serve((r) => r.WITH('guard').GET(open)).get('/');
                expect(res.status).toBe(500);
            },
        );
    }

    it('MIDDLEWARE 와 핸들러의 빈 거절도 500 이다', async () => {
        const reject = () => Promise.reject(undefined);
        expect((await serve((r) => r.MIDDLEWARE(reject).GET(open)).get('/')).status).toBe(500);
        expect((await serve((r) => r.GET(reject)).get('/')).status).toBe(500);
    });
});

describe('WITH', () => {
    class Guard {
        check() {}
    }
    it.each([
        ['빈 객체', {}],
        ['메서드가 prototype 에 있는 인스턴스', new Guard()],
        ['기다리지 않은 promise', Promise.resolve(() => {})],
    ])('%s 는 실행할 가드가 없으므로 던진다', (_name, guard) => {
        di.middlewares = { guard };
        expect(() => (new ExpressRouter() as any).WITH('guard')).toThrow(/실행할 함수가 없습니다/);
    });

    it.each([
        ['인자 3개', (req: any, res: any) => res.json(req.with)],
        [
            '인자 6개',
            (req: any, res: any, _n: any, _i: any, _r: any, _d: any) => res.json(req.with),
        ],
        ['injectedMiddleware', injectedMiddleware((req, res) => void res.json((req as any).with))],
    ])('%s 가드가 req.with 로 파라미터를 받는다', async (_name, guard) => {
        di.middlewares = { guard };
        const res = await serve((r) => r.WITH('guard', { role: 'admin' }).GET(open)).get('/');
        expect(res.body).toEqual({ guard: { role: 'admin' } });
    });
});

describe('serialize', () => {
    const secretUser = { id: 1n, password: 'x' };
    const options = { serialize: { omit: ['password'] } };

    it.each<[string, (req: any, res: any) => any]>([
        ['반환값', () => secretUser],
        ['res.json()', (_req, res) => void res.json(secretUser)],
        ['return res.json()', (_req, res) => res.json(secretUser)],
        ['res.send()', (_req, res) => void res.send(secretUser)],
        ['늦은 콜백', (_req, res) => void setTimeout(() => res.json(secretUser), 5)],
    ])('%s 에 적용된다', async (_name, handler) => {
        expect((await serve((r) => r.GET(handler, options)).get('/')).body).toEqual({ id: '1' });
    });

    it('비동기 serializer 도 res.json() 에 적용된다', async () => {
        const serialize = async (user: any) => ({ id: Number(user.id) });
        const res = await serve((r) =>
            r.GET((_q: any, s: any) => s.json(secretUser), { serialize }),
        ).get('/');
        expect(res.body).toEqual({ id: 1 });
    });

    it('serializer 가 실패하면 원본 대신 500 을 보낸다', async () => {
        for (const serialize of [
            () => { throw new Error('boom'); }, // prettier-ignore
            async () => { throw new Error('boom'); }, // prettier-ignore
        ]) {
            const res = await serve((r) =>
                r.GET((_q: any, s: any) => s.json(secretUser), { serialize }),
            ).get('/');
            expect(res.status).toBe(500);
            expect(res.text).not.toContain('password');
        }
    });

    it('오류 본문은 건드리지 않는다', async () => {
        const res = await serve((r) =>
            r.GET((_q: any, s: any) => s.status(404).json({ password: 'n/a' }), options),
        ).get('/');
        expect(res.body).toEqual({ password: 'n/a' });
    });

    it('*_VALIDATED 핸들러의 res.json() 에도 적용된다', async () => {
        const res = await serve((r) =>
            r.GET_VALIDATED({}, { 200: {} }, (_q: any, s: any) => s.json(secretUser), options),
        ).get('/');
        expect(res.body).toEqual({ id: '1' });
    });
});

describe('보내지 않은 반환값', () => {
    class Row {
        id = 1;
    }
    /** 핸들러가 돌려준 뒤 응답을 끝내 요청이 매달리지 않게 한다. */
    const later = (value: unknown) => (_q: any, s: any) => {
        setTimeout(() => s.end(), 5);
        return value;
    };
    const spyWarn = () => jest.spyOn(log, 'Warn').mockImplementation((() => log) as any);

    it.each<[string, unknown]>([
        ['객체', { password: 'hunter2' }],
        ['prototype 없는 객체', Object.assign(Object.create(null), { password: 'hunter2' })],
        ['배열', ['hunter2']],
    ])('%s 이면 라우트마다 한 번 경고하고 값과 쿼리는 적지 않는다', async (_name, value) => {
        const warn = spyWarn();
        const api = serve((r) =>
            r
                .GET(later(value), { path: '/items/:id' })
                .POST(async (q: any, s: any) => later(value)(q, s)),
        );
        await api.get('/items/7?token=abc');
        await api.get('/items/8');
        await api.post('/');
        const lines = warn.mock.calls.map((call) => JSON.stringify(call));
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain('GET /items/:id');
        expect(lines[0]).toContain('res.json()');
        expect(lines[1]).toContain('POST /');
        expect(lines.join()).not.toMatch(/hunter2|password|token|abc/);
    });

    it('NOTFOUND 와 USE_HANDLER 도 알린다', async () => {
        const warn = spyWarn();
        await serve((r) => r.NOTFOUND(later({}))).get('/nope?q=1');
        await serve((r) => r.USE_HANDLER(later({}))).get('/any?q=1');
        expect(warn.mock.calls.map(([line]) => String(line).split(' returned')[0])).toEqual([
            'GET /{*notFound}',
            'GET /any',
        ]);
    });

    it.each<[string, (req: any, res: any) => any]>([
        ['return res.json()', (_q, s) => s.json({ a: 1 })],
        ['res.json() 뒤에 돌려준 객체', (_q, s) => (s.json({ a: 1 }), { a: 1 })],
        ['스트림', (_q, s) => Readable.from(['x']).pipe(s)],
        ['타이머', (_q, s) => setTimeout(() => s.end(), 5)],
        ['숫자', later(1)],
        ['불리언', later(true)],
        ['undefined', later(undefined)],
        ['클래스 인스턴스', later(new Row())],
    ])('%s 는 알리지 않는다', async (_name, handler) => {
        const warn = spyWarn();
        await serve((r) => r.GET(handler)).get('/');
        expect(warn).not.toHaveBeenCalled();
    });

    it('클라이언트가 끊은 뒤에 돌려준 값과 serialize 로 보낸 값은 알리지 않는다', async () => {
        const warn = spyWarn();
        await serve((r) => r.GET(() => ({ a: 1 }), { serialize: { pick: ['a'] } })).get('/');
        const gone = (_q: any, s: any) => (s.destroy(), { a: 1 });
        await expect(serve((r) => r.GET(gone)).get('/')).rejects.toThrow();
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('*_FILE', () => {
    const count = (req: any, res: any) => void res.json({ size: req.file?.size ?? 0 });

    it('path 옵션 경로에 등록된다', async () => {
        const api = serve((r) =>
            r
                .POST_SINGLE_FILE(multer.memoryStorage(), 'f', count, { path: '/avatar' })
                .PUT_ANY_FILE(multer.memoryStorage(), count, { path: '/any' }),
        );
        const file = Buffer.from('abc');
        expect((await api.post('/avatar').attach('f', file, 'a.txt')).body).toEqual({ size: 3 });
        expect((await api.post('/').attach('f', file, 'a.txt')).status).toBe(404);
        expect((await api.put('/any').attach('f', file, 'a.txt')).status).toBe(200);
    });

    it('기본으로 필드 100개까지만 받고, 지정하면 늘어난다', async () => {
        const send = async (options?: object) => {
            const req = serve((r) =>
                r.POST_SINGLE_FILE(multer.memoryStorage(), 'f', count, options),
            ).post('/');
            for (let i = 0; i < 101; i++) req.field(`k${i}`, '1');
            return (await req).status;
        };
        expect(await send()).toBe(400);
        expect(await send({ limits: { fields: 200 } })).toBe(200);
    });

    it('메모리 저장소는 기본으로 파일당 50MB 까지다', async () => {
        const res = await serve((r) => r.POST_SINGLE_FILE(multer.memoryStorage(), 'f', count))
            .post('/')
            .attach('f', Buffer.alloc(50 * 1024 * 1024 + 1), 'big');
        expect(res.status).toBe(413);
    });

    it('fileSize 없는 디스크 저장소는 등록할 때 경고한다', () => {
        const warn = jest.spyOn(log, 'Warn').mockImplementation((() => log) as any);
        const disk = () => multer.diskStorage({});
        new ExpressRouter().POST_SINGLE_FILE(disk(), 'f', count, { fileSize: 10 });
        new ExpressRouter().POST_SINGLE_FILE(multer.memoryStorage(), 'f', count);
        expect(warn).not.toHaveBeenCalled();
        new ExpressRouter().POST_SINGLE_FILE(disk(), 'f', count);
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

it('*_SLUG_VALIDATED_EXACT 는 이름과 번호로 params 를 준다', async () => {
    const api = serve((r) => {
        r.GET_SLUG_VALIDATED_EXACT(
            ['userId', 'postId'],
            { params: { userId: { type: 'number', required: true } } },
            { 200: {} },
            (q: any, s: any) => s.json({ params: q.params, valid: q.validatedData.params }),
        );
        r.POST_SLUG_VALIDATED_EXACT(['id', '*'], {}, { 200: {} }, (q: any, s: any) =>
            s.json(q.params),
        );
    });
    expect((await api.get('/7/a%20b')).body).toEqual({
        params: { '0': '7', '1': 'a b', userId: '7', postId: 'a b' },
        valid: { userId: 7 },
    });
    expect((await api.post('/1/x/y')).body).toMatchObject({ id: '1', wildcard: ['x', 'y'] });
});
