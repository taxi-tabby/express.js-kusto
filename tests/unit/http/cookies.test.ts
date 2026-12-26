import crypto, { createHmac } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {
    cookieParser,
    JSONCookie,
    JSONCookies,
    parseCookies,
    signedCookie,
    signedCookies,
} from '@lib/http/routing/cookieMiddleware';

const sign = (value: string, secret: string) =>
    `s:${value}.${createHmac('sha256', secret).update(value).digest('base64').replace(/=+$/, '')}`;

function run(cookie: string | undefined, ...args: Parameters<typeof cookieParser>) {
    const req = { headers: { cookie } } as any;
    const next = jest.fn();
    cookieParser(...args)(req, {} as any, next);
    expect(next).toHaveBeenCalledWith();
    return req;
}

describe('parseCookies', () => {
    it.each<[string, Record<string, string>]>([
        ['a=1; b=2', { a: '1', b: '2' }],
        ['a=1;b=2;', { a: '1', b: '2' }],
        ['a=1; a=2', { a: '1' }],
        ['\t a \t=\t 1 ;b=', { a: '1', b: '' }],
        ['a="x y"; b="; c=""', { a: 'x y', b: '', c: '' }],
        ['a=b=c', { a: 'b=c' }],
        ['flag; a=1; other', { a: '1' }],
        ['a=%ED%95%9C; b=%zz', { a: '한', b: '%zz' }],
        ['=v', { '': 'v' }],
        ['=', {}],
        ['', {}],
    ])('%j', (header, expected) => {
        expect(parseCookies(header)).toEqual(expected);
    });

    it('decode 를 바꿀 수 있고, 던지면 원래 값을 쓴다', () => {
        expect(parseCookies('a=x', { decode: (v) => `${v}!` })).toEqual({ a: 'x!' });
        const decode = () => {
            throw new Error('no');
        };
        expect(parseCookies('a=x', { decode })).toEqual({ a: 'x' });
    });
});

describe('cookieParser', () => {
    it('쿠키가 없으면 빈 객체를 채운다', () => {
        const req = run(undefined);
        expect(Object.keys(req.cookies)).toEqual([]);
        expect(Object.keys(req.signedCookies)).toEqual([]);
        expect(req.secret).toBeUndefined();
    });

    it('옵션이 null 이어도 읽는다', () => {
        expect(run('a=1', undefined, null as any).cookies).toEqual({ a: '1' });
    });

    it('이미 읽은 요청은 건드리지 않는다', () => {
        const req = { headers: { cookie: 'a=1' }, cookies: { b: '2' } } as any;
        cookieParser()(req, {} as any, jest.fn());
        expect(req).toEqual({ headers: { cookie: 'a=1' }, cookies: { b: '2' } });
    });

    it('서명 쿠키와 JSON 쿠키를 나눠 준다. 교체된 비밀값도 받는다', () => {
        const old = encodeURIComponent(sign('j:{"id":1}', 'old'));
        const now = encodeURIComponent(sign('bob', 'new'));
        const req = run(`o=${old}; n=${now}; p=j:[1]; q=plain`, ['new', 'old']);
        expect(req.secret).toBe('new');
        expect(req.signedCookies).toEqual({ o: { id: 1 }, n: 'bob' });
        expect(req.cookies).toEqual({ p: [1], q: 'plain' });
    });

    it('비밀값이 없으면 서명 쿠키를 그대로 둔다', () => {
        const req = run('a=s:x.y');
        expect(req.cookies).toEqual({ a: 's:x.y' });
        expect(Object.keys(req.signedCookies)).toEqual([]);
    });

    it('Express 의 res.cookie 가 만든 쿠키를 읽는다', async () => {
        const app = express();
        app.use(cookieParser('secret'));
        app.get('/set', (_req, res) => {
            res.cookie('s', { a: 1 }, { signed: true }).cookie('p', '값').end();
        });
        app.get('/get', (req, res) => {
            res.json({ cookies: req.cookies, signed: req.signedCookies });
        });
        const set = await request(app).get('/set');
        const cookies = (set.headers['set-cookie'] as unknown as string[]).map(
            (c) => c.split(';')[0],
        );
        const got = await request(app).get('/get').set('Cookie', cookies.join('; '));
        expect(got.body).toEqual({ cookies: { p: '값' }, signed: { s: { a: 1 } } });
    });
});

describe('쿠키 도우미', () => {
    it('JSONCookie / JSONCookies', () => {
        expect(JSONCookie('j:{"a":1}')).toEqual({ a: 1 });
        for (const value of ['x', 'j:{', undefined, 1]) {
            expect(JSONCookie(value as string)).toBeUndefined();
        }
        // 거짓 값은 원래 문자열로 남는다.
        expect(JSONCookies({ a: 'j:null', b: 'j:0', c: 'j:1' })).toEqual({
            a: 'j:null',
            b: 'j:0',
            c: 1,
        });
    });

    it('signedCookie / signedCookies', () => {
        expect(signedCookie(sign('a.b', 'k'), 'k')).toBe('a.b');
        expect(signedCookie('plain', 'k')).toBe('plain');
        expect(signedCookie(undefined as any, 'k')).toBeUndefined();
        expect(signedCookie(sign('a', 'k'), [])).toBe(false);
        const cookies: Record<string, string> = { a: sign('1', 'k'), b: 's:1.bad', c: 'x' };
        expect(signedCookies(cookies, 'k')).toEqual({ a: '1', b: false });
        expect(cookies).toEqual({ c: 'x' });
    });
});

describe('쿠키 — 보안', () => {
    it('고친 값·잘린 서명·없는 서명·다른 비밀값을 모두 거부한다', () => {
        const good = sign('user=1', 'k');
        const forged = [
            good.replace('user=1', 'user=2'),
            good.slice(0, -1),
            `${good}=`,
            `${good}x`,
            's:user=1',
            's:user=1.',
            's:',
            's:.',
            sign('user=1', 'other'),
            sign('user=1', ''),
        ];
        for (const value of forged) expect(signedCookie(value, 'k')).toBe(false);
    });

    it('길이가 틀린 서명에는 HMAC 을 계산하지 않는다', () => {
        const spy = jest.spyOn(crypto, 'createHmac');
        try {
            run(`${'x=s:.;'.repeat(100)} y=s:v.${'A'.repeat(42)}; z=s:v`, ['k1', 'k2']);
            expect(spy).not.toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
    });

    it('위조한 서명 쿠키는 일반 쿠키로 새지 않는다', () => {
        const req = run('admin=s:1.forged', 'k');
        expect(req.signedCookies).toEqual({ admin: false });
        expect('admin' in req.cookies).toBe(false);
    });

    it.each([[['']], [['k', '']], [[undefined]], [[1]]])(
        '비었거나 문자열이 아닌 비밀값 %j 는 만들 때 거부한다',
        (secret) => {
            expect(() => cookieParser(secret as string[])).toThrow(/secret/i);
            expect(() => signedCookie(sign('a', ''), secret as string[])).toThrow(/secret/i);
        },
    );

    it('빈 문자열 비밀값은 원본처럼 "비밀값 없음" 이다', () => {
        expect(run(`a=${encodeURIComponent(sign('1', ''))}`, '').signedCookies).toEqual({});
    });

    it('__proto__ 쿠키로 프로토타입을 바꾸지 못한다', () => {
        const signed = encodeURIComponent(sign('j:{"admin":true}', 'k'));
        const req = run(`__proto__=j:{"admin":true}; __proto__=${signed}; a=1`, 'k');
        expect(req.cookies.admin).toBeUndefined();
        expect(req.signedCookies.admin).toBeUndefined();
        expect(({} as any).admin).toBeUndefined();
        expect(req.cookies).toEqual({ a: '1' });
    });

    it('긴 공백과 구분자에 걸리는 시간이 길이에 비례한다', () => {
        const startedAt = Date.now();
        parseCookies(`a=${' '.repeat(2_000_000)}x`);
        parseCookies(`${' '.repeat(2_000_000)}`);
        parseCookies(';'.repeat(2_000_000));
        parseCookies(`${'a;'.repeat(1_000_000)}=`);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
    });
});
