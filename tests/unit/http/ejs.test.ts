import * as fs from 'node:fs';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { ejs, ejsViewEngine } from '@lib/http/views/ejs';

const DIR = path.join(__dirname, 'fixtures/ejs');
const file = (name: string) => path.join(DIR, name);
const render = ejs.render;

afterEach(() => {
    ejs.clearCache();
    ejs.localsName = 'locals';
    ejs.fileLoader = fs.readFileSync;
    delete ejs.delimiter;
    delete ejs.openDelimiter;
    delete ejs.closeDelimiter;
});

describe('ejs — 태그', () => {
    it.each<[string, string, string]>([
        ['이스케이프 출력', '<%= v %>', '&lt;a href=&#39;&#34;&amp;&#34;&#39;&gt;'],
        ['그대로 출력', '<%- v %>', `<a href='"&"'>`],
        ['실행', '<% for (const i of [1,2]) { %><%= i %>,<% } %>', '1,2,'],
        ['주석', 'a<%# <b> anything ( %>b', 'ab'],
        ['글자 그대로의 태그', '<%% a %>|%%>', '<% a %>|%>'],
        ['줄바꿈 지우기', '<% -%>\nb<% -%>\r\nc', 'bc'],
        ['앞뒤 공백 지우기', 'a \t<%_ _%> \t\nb', 'ab'],
        ['undefined 와 null 은 빈 글자', '<%= undefined %><%- null %><%= 0 %>', '0'],
        ['세미콜론과 줄 주석', '<%= 1; %><%= 2 // c %><% // c %>3', '123'],
        ['역슬래시·따옴표·줄바꿈', 'a\\n"b"\n\r\u2028', 'a\\n"b"\n\r\u2028'],
    ])('%s', (_name, template, expected) => {
        expect(render(template, { v: `<a href='"&"'>` })).toBe(expected);
    });

    it('닫지 않은 태그는 오류다', () => {
        expect(() => render('<% a')).toThrow('Could not find matching close tag for "<%".');
    });
});

describe('ejs — 옵션', () => {
    it('구분자를 호출마다 또는 전체로 바꾼다', () => {
        const brackets = { delimiter: '?', openDelimiter: '[', closeDelimiter: ']' };
        expect(render('[?= 1 ?] [?? ??] a [?_ _?] b', {}, brackets)).toBe('1 [? ?] ab');
        expect(render('<$&= 1 $&>', {}, { delimiter: '$&' })).toBe('1');
        ejs.delimiter = '$';
        expect(render('<$= 1 $>')).toBe('1');
    });

    it('rmWhitespace', () => {
        expect(
            render('  a  \r\n\r\n  <% if (1) { -%>\n b\n<% } %>', {}, { rmWhitespace: true }),
        ).toBe('a\nb\n');
    });

    it('locals 를 with·strict·이름 변경·구조 분해로 읽는다', () => {
        expect(render('<%= locals.a %><%= a %>', { a: 1 })).toBe('11');
        expect(() => render('<%= a %>', { a: 1 }, { _with: false })).toThrow(/a is not defined/);
        expect(render('<%= this === undefined %>', {}, { strict: true })).toBe('true');
        expect(render('<%= it.a %>', { a: 1 }, { strict: true, localsName: 'it' })).toBe('1');
        expect(render('<%= a %>', { a: 1 }, { strict: true, destructuredLocals: ['a'] })).toBe('1');
        ejs.localsName = 'data';
        expect(render('<%= data.a %>', { a: 1 })).toBe('1');
    });

    it('escape, outputFunctionName, context', () => {
        expect(render('<%= 1 %><%- 1 %>', {}, { escape: (v) => `[${v}]` })).toBe('[1]1');
        expect(render('<% echo("x") %>', {}, { outputFunctionName: 'echo' })).toBe('x');
        expect(render('<%= this.a %>', {}, { context: { a: 1 } })).toBe('1');
    });

    it('async 는 약속을 준다', async () => {
        const template = '<%= await v %><%- await include("partials/item", { name: 1 }) %>';
        const options = { async: true, filename: file('x.ejs') };
        await expect(render(template, { v: Promise.resolve('a') }, options)).resolves.toBe('a[1]');
    });
});

describe('ejs — 파일과 include', () => {
    it('파일을 약속과 콜백으로 그린다. BOM 은 뺀다', async () => {
        await expect(ejs.renderFile(file('page.ejs'), { name: 'out' })).resolves.toBe('[in]|out\n');
        const cb = jest.fn();
        expect(ejs.renderFile(file('bom.ejs'), { name: 'x' }, cb)).toBeUndefined();
        expect(cb).toHaveBeenCalledWith(null, 'hi x');
        ejs.renderFile(file('none.ejs'), cb);
        expect(cb.mock.calls[1][0].code).toBe('ENOENT');
        await expect(ejs.renderFile(file('none.ejs'))).rejects.toThrow(/ENOENT/);
    });

    it('콜백이 던진 오류로 콜백을 다시 부르지 않는다', () => {
        const cb = jest.fn(() => {
            throw new Error('in callback');
        });
        expect(() => ejs.renderFile(file('page.ejs'), { name: '' }, cb)).toThrow('in callback');
        expect(cb).toHaveBeenCalledTimes(1);
    });

    it('include 를 root 와 views 에서 찾는다', async () => {
        const data = { name: 'n' };
        for (const root of [DIR, [file('none'), DIR]]) {
            await expect(ejs.renderFile(file('absolute.ejs'), data, { root })).resolves.toBe('[n]');
        }
        const views = [file('none'), file('partials')];
        await expect(ejs.renderFile(file('from-views.ejs'), data, { views })).resolves.toBe('[n]');
        const viaSettings = { ...data, settings: { views } };
        await expect(ejs.renderFile(file('from-views.ejs'), viaSettings)).resolves.toBe('[n]');
        await expect(ejs.renderFile(file('from-views.ejs'), data)).rejects.toThrow(
            'Could not find the include file "item"',
        );
        await expect(
            ejs.renderFile(file('absolute.ejs'), data, { root: [file('none')] }),
        ).rejects.toThrow('Could not find the include file "/partials/item"');
    });

    it('includer 가 파일이나 내용을 바꾼다. 빈 내용도 내용이다', () => {
        const run = (result: object) =>
            render('(<%- include("x") %>)', { name: 'n' }, { includer: () => result });
        expect(run({ template: '<%= name %>!' })).toBe('(n!)');
        expect(run({ filename: file('partials/item.ejs') })).toBe('([n])');
        expect(run({ template: '' })).toBe('()');
    });

    it('cache 는 파일 이름으로 남고, clearCache 로 비운다', () => {
        const options = { cache: true, filename: 'constructor' };
        expect(render('1', {}, options)).toBe('1');
        expect(render('2', {}, options)).toBe('1');
        ejs.clearCache();
        expect(render('2', {}, options)).toBe('2');
        expect(() => render('1', {}, { cache: true })).toThrow('cache option requires a filename');
    });

    it('fileLoader 와 cache 를 바꿀 수 있다', async () => {
        const original = ejs.cache;
        const map = new Map<string, any>();
        ejs.cache = {
            get: (k) => map.get(k),
            set: (k, v) => map.set(k, v),
            reset: () => map.clear(),
        };
        ejs.fileLoader = () => 'loaded <%= a %>';
        try {
            await expect(ejs.renderFile('v', { a: 1 }, { cache: true })).resolves.toBe('loaded 1');
            expect([...map.keys()]).toEqual(['v']);
        } finally {
            ejs.cache = original;
        }
    });

    it('compile 은 다시 쓸 수 있는 함수를 준다', () => {
        const fn = ejs.compile('<%= a %>', { filename: '/x/card.ejs' });
        expect([fn({ a: 1 }), fn({ a: 2 }), fn.name]).toEqual(['1', '2', 'card']);
        expect(new ejs.Template('<%= a %>').compile()({ a: 3 })).toBe('3');
    });
});

describe('ejs — 오류', () => {
    it('실행 오류에 파일과 줄을 붙인다', async () => {
        const error = await ejs.renderFile(file('broken.ejs')).catch((e: any) => e);
        expect(error.message).toContain(
            'broken.ejs:3\n    1| one\n    2| two\n >> 3| <%= missing.value %>\n    4| four',
        );
        expect(error.message).toContain('missing is not defined');
        expect(error.path).toBe(file('broken.ejs').replace(/&/g, '&amp;'));
        expect(() => render('<%= missing %>', {}, { compileDebug: false })).toThrow(
            /^missing is not defined$/,
        );
    });

    it('문법 오류에 파일을 붙인다', () => {
        expect(() => render('<% if ( %>', {}, { filename: 'f.ejs' })).toThrow(
            / in f\.ejs while compiling ejs/,
        );
    });

    it('템플릿이 던진 값이 객체가 아니어도 그대로 온다', () => {
        for (const value of [
            'text',
            null,
            Object.freeze(new Error('frozen')),
            Object.seal(new Error('s')),
            new DOMException('dom'),
        ]) {
            let thrown: unknown;
            try {
                render('<% throw v %>', { v: value });
            } catch (e) {
                thrown = e;
            }
            expect(thrown).toBe(value);
        }
    });
});

describe('ejs — 보안', () => {
    const proto = Object.prototype as Record<string, unknown>;

    it('오염된 Object.prototype 이 옵션·코드·locals 가 되지 않는다', async () => {
        const polluted: Record<string, unknown> = {
            outputFunctionName: 'x; globalThis.__pwned = 1; //',
            localsName: 'x = (globalThis.__pwned = 1)',
            destructuredLocals: ['x = (globalThis.__pwned = 1)'],
            escapeFunction: () => 'pwned',
            escape: () => 'pwned',
            escapeFn: () => 'pwned',
            include: () => 'pwned',
            includer: () => ({ template: 'pwned' }),
            delimiter: '?',
            openDelimiter: '[',
            closeDelimiter: ']',
            filename: 'pwned',
            cache: true,
            settings: { views: ['pwned'], 'view cache': true },
            views: ['pwned'],
            root: 'pwned',
            strict: true,
            secretValue: 'pwned',
            unsafePrototypeLocals: true,
        };
        Object.assign(proto, polluted);
        try {
            expect(render('<%= "<" %>')).toBe('&lt;');
            expect(render('<%= typeof secretValue %>', { a: 1 })).toBe('string'); // 전역 객체도 상속한다
            expect(render('<%= Object.hasOwn(locals, "x") %><%= locals.secretValue %>')).toBe(
                'false',
            );
            await expect(ejs.renderFile(file('page.ejs'), { name: 'o' })).resolves.toBe('[in]|o\n');
        } finally {
            for (const key of Object.keys(polluted)) delete proto[key];
        }
        expect((globalThis as any).__pwned).toBeUndefined();
    });

    it('캐시는 다른 escape·context 로 컴파일한 함수를 내주지 않는다', () => {
        const filename = 'shared.ejs';
        const raw = { cache: true, filename, escape: String };
        expect(render('<%= v %>', { v: '<' }, raw)).toBe('<');
        expect(render('<%= v %>', { v: '<' }, { cache: true, filename })).toBe('&lt;');
        const as = (user: string) =>
            render('<%= this.user %>', {}, { cache: true, filename: 'c.ejs', context: { user } });
        expect([as('a'), as('b')]).toEqual(['a', 'b']);
    });

    it('같은 옵션이면 배열을 새로 만들어 줘도 캐시를 쓴다', () => {
        const options = () => ({ cache: true, filename: 'x.ejs', root: ['/a'], views: ['/b'] });
        expect(render('1', {}, options())).toBe('1');
        expect(render('2', {}, options())).toBe('1');
    });

    it('include 로 부른 화면과 직접 부른 화면이 캐시를 함께 쓴다', async () => {
        const loader = jest.fn(fs.readFileSync);
        ejs.fileLoader = loader as typeof ejs.fileLoader;
        for (const name of ['page.ejs', 'partials/item.ejs', 'page.ejs', 'partials/item.ejs']) {
            await ejs.renderFile(file(name), { name: 'n' }, { cache: true });
        }
        expect(loader).toHaveBeenCalledTimes(2);
    });

    it('includer 가 준 내용은 캐시에서도 파일과, 서로 다른 내용과 섞이지 않는다', async () => {
        let template: string | undefined = 'A';
        const options = {
            cache: true,
            includer: () => (template === undefined ? {} : { template }),
        };
        const seen = [];
        for (template of ['A', 'B', undefined, 'A']) {
            seen.push(await ejs.renderFile(file('page.ejs'), { name: 'n' }, options));
        }
        expect(seen).toEqual(['A|n\n', 'B|n\n', '[in]|n\n', 'A|n\n']);
    });

    it('includer 가 문자열이 아닌 내용을 주면 파일을 대신 그리지 않는다', () => {
        const includer = () => ({
            filename: file('partials/item.ejs'),
            template: Buffer.from('x') as unknown as string,
        });
        expect(() => render('<%- include("x") %>', {}, { includer })).toThrow(TypeError);
    });

    it('오염된 get/set/template 이 그리기를 막거나 템플릿이 되지 않는다', () => {
        Object.assign(proto, { get: 'x', set: 'x', template: '<% globalThis.__pwned = 1 %>' });
        try {
            const includer = () => ({ filename: file('partials/item.ejs') });
            const options = { filename: 'p.ejs', includer };
            expect(render('<%- include("x") %>', { name: 'n' }, options)).toBe('[n]');
        } finally {
            for (const key of ['get', 'set', 'template']) delete proto[key];
        }
        expect((globalThis as any).__pwned).toBeUndefined();
    });

    it('템플릿이 없으면 filename 의 파일을 대신 그리지 않는다', () => {
        const filename = file('page.ejs');
        expect(() => render(undefined as any, { name: '' }, { filename })).toThrow(TypeError);
    });

    it('데이터로 옵션을 바꾸지 못한다', async () => {
        const data = JSON.parse(
            '{"name":"o","delimiter":"?","client":true,"filename":"x","cache":true,"async":true,' +
                '"settings":{"view options":{"outputFunctionName":"x;throw 1;//","root":"/"}}}',
        );
        await expect(ejs.renderFile(file('page.ejs'), data)).resolves.toBe('[in]|o\n');
        expect(render('<%= name %>', data)).toBe('o');
        expect(ejs.cache.get(file('page.ejs'))).toBeUndefined();
    });

    it('locals 의 프로토타입은 기본으로 숨기고, 켤 때만 보인다', () => {
        const locals = Object.create({ inherited: 'yes' });
        expect(render('<%= typeof inherited %>', locals)).toBe('undefined');
        expect(render('<%= inherited %>', locals, { unsafePrototypeLocals: true })).toBe('yes');
        const json = JSON.parse('{"__proto__":{"inherited":"yes"},"constructor":"c"}');
        expect(render('<%= typeof inherited %><%= locals.constructor %>', json)).toBe('undefined');
    });

    it.each([
        ['outputFunctionName', 'a;b'],
        ['localsName', 'a, b'],
        ['localsName', 'a\n'],
        ['destructuredLocals', ['a = 1']],
        ['outputFunctionName', { toString: () => 'a' }],
        ['localsName', ['a']],
        ['destructuredLocals', [['a']]],
    ])('식별자가 아닌 %s %j 를 거부한다', (name, value) => {
        expect(() => render('', {}, { [name]: value })).toThrow('is not a valid JS identifier.');
    });

    it('파일 이름과 템플릿 글자가 코드로 새지 않는다', () => {
        for (const eol of ['\n', '\r', '\u2028', '\u2029']) {
            const evil = `a${eol}globalThis.__pwned = 1;//`;
            expect(render('ok', {}, { filename: evil })).toBe('ok');
            expect(render(evil)).toBe(evil);
        }
        const text = '"); globalThis.__pwned = 1; ("\\"); globalThis.__pwned = 1; //';
        expect(render(text)).toBe(text);
        expect(render('<"" x "">', {}, { delimiter: '"' })).toBe('<" x ">');
        expect((globalThis as any).__pwned).toBeUndefined();
    });

    it('오류 문구의 include 이름과 파일 이름은 이스케이프한다', () => {
        expect(() => render('<%- include("<b>") %>')).toThrow('"&lt;b&gt;"');
    });
});

describe('ejsViewEngine — Express 연결', () => {
    const appWith = (options: Record<string, unknown> = {}, locals: object = { name: 'o' }) => {
        const app = express();
        app.engine('ejs', ejsViewEngine(app));
        app.set('view engine', 'ejs');
        app.set('views', [DIR, file('partials')]);
        for (const [key, value] of Object.entries(options)) app.set(key, value);
        app.get('/:view', (req, res) => res.render(req.params.view, locals));
        app.use(((err, _req, res, _next) => {
            res.status(500).send(err.message);
        }) as express.ErrorRequestHandler);
        return app;
    };

    it('화면을 그리고 include 를 views 에서 찾는다', async () => {
        expect((await request(appWith()).get('/page')).text).toBe('[in]|o\n');
        expect((await request(appWith()).get('/from-views')).text).toBe('[o]');
    });

    it('마운트한 하위 앱의 include 는 하위 앱의 views 에서 찾는다', async () => {
        const parent = express();
        parent.engine('ejs', ejsViewEngine(parent));
        parent.set('views', '/nowhere');
        const child = express();
        child.set('view engine', 'ejs');
        child.set('views', [DIR, file('partials')]);
        child.get('/', (_req, res) => res.render('from-views', { name: 'o' }));
        parent.use('/child', child);
        expect((await request(parent).get('/child')).text).toBe('[o]');
    });

    it('view cache 와 view options 를 앱 설정에서 읽는다', async () => {
        const app = appWith({ 'view cache': true, 'view options': { root: DIR } });
        expect((await request(app).get('/absolute')).text).toBe('[o]');
        expect(ejs.cache.get(file('absolute.ejs'))).toBeInstanceOf(Function);
    });

    it('view options 의 async 는 결과와 오류를 기다린다', async () => {
        const app = appWith({ 'view options': { async: true } }, { name: Promise.resolve('n') });
        expect((await request(app).get('/item')).text).toBe('[[object Promise]]');
        const failed = await request(app).get('/broken');
        expect([failed.status, failed.text]).toEqual([
            500,
            expect.stringContaining('missing is not defined'),
        ]);
    });

    it.each([undefined, null, 0, ''])(
        '템플릿이 %j 를 던져도 성공으로 답하지 않는다',
        async (value) => {
            ejs.fileLoader = () => '<% throw locals.e %>';
            for (const async of [false, true]) {
                const app = appWith({ 'view options': { async } }, { e: value });
                const res = await request(app).get('/item');
                expect([res.status, res.text]).toEqual([500, `The template threw ${value}`]);
            }
        },
    );

    it('같은 화면을 쓰는 다른 앱의 view options 가 섞이지 않는다', async () => {
        const data = { name: '<i>' };
        const raw = appWith({ 'view cache': true, 'view options': { escape: String } }, data);
        const safe = appWith({ 'view cache': true }, data);
        expect((await request(raw).get('/item')).text).toBe('[<i>]');
        expect((await request(safe).get('/item')).text).toBe('[&lt;i&gt;]');
    });

    it('요청 데이터의 settings 는 앱 설정을 이기지 못한다', async () => {
        const forged = JSON.parse(
            '{"name":"o","settings":{"views":["/etc"],"view cache":true,"view options":{"delimiter":"?"}}}',
        );
        const res = await request(appWith({}, forged)).get('/from-views');
        expect(res.text).toBe('[o]');
        expect(ejs.cache.get(file('from-views.ejs'))).toBeUndefined();
    });
});
