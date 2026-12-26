/**
 * EJS 템플릿 엔진. 문법·옵션·오류 문구가 EJS 7.0.2 와 같다.
 *
 * Based on EJS (https://github.com/mde/ejs), Copyright Matthew Eernisse, licensed under the Apache
 * License, Version 2.0. Rewritten in TypeScript and modified; see THIRD_PARTY_NOTICES.md.
 *
 * 일부러 다르게 한 것:
 * - 생성 코드의 파일 이름에서 U+2028/2029 를 이스케이프한다. `//# sourceURL=` 주석이 그 글자에서
 *   끝나 뒤가 코드로 실행된다.
 * - 식별자 옵션은 문자열만 받는다. 검사한 뒤 다른 글자로 바뀌는 객체를 막는다.
 * - 옵션과 캐시를 `Object.prototype` 에서 읽지 않는다.
 * - `includer` 가 문자열이 아닌 내용을 주면 던진다.
 * - 캐시는 파일 이름이 같아도 옵션(`escape`, `context` 등)이 다르면 다시 컴파일한다.
 * - 템플릿이 던진 값을 고칠 수 없으면(문자열, 얼린 객체, DOMException) 그대로 던진다.
 * - 찾지 못한 절대 경로 include 도 이름을 알려 준다.
 *
 * **템플릿 글자는 코드다.** 사용자가 보낸 글자를 템플릿이나 옵션으로 쓰면 안 된다. 데이터로만 준다.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Application } from 'express';
import { log } from '@ext/winston';

export type EjsData = Record<string, unknown>;
export type EjsCallback = (err: Error | null, html?: string) => void;
/** `async` 옵션이면 약속을 준다. */

export type EjsTemplateFunction = (data?: any) => any;

export interface EjsIncluderResult {
    filename?: string;
    template?: string;
}

export interface EjsOptions {
    /** 컴파일한 함수를 `filename` 으로 기억한다. */
    cache?: boolean;
    /** 캐시의 이름, 상대 경로 include 의 기준, 오류 문구에 쓴다. */
    filename?: string;
    /** `/` 로 시작하는 include 를 찾을 폴더(들). */
    root?: string | string[];
    /** 상대 경로 include 를 찾을 폴더들. */
    views?: string[];
    /** 템플릿 안의 `this`. */
    context?: unknown;
    /** `context` 의 옛 이름. */
    scope?: unknown;
    /** `false` 면 오류에 파일과 줄을 붙이지 않는다. */
    compileDebug?: boolean;
    /** 만든 코드를 Debug 로그에 적는다. */
    debug?: boolean;
    delimiter?: string;
    openDelimiter?: string;
    closeDelimiter?: string;
    strict?: boolean;
    /** `false` 면 변수를 `locals.이름` 으로만 읽는다. `strict` 면 항상 `false`. */
    _with?: boolean;
    /** locals 의 프로토타입에 있는 값도 변수로 보이게 한다. 프로토타입 오염에 노출된다. */
    unsafePrototypeLocals?: boolean;
    destructuredLocals?: string[];
    localsName?: string;
    rmWhitespace?: boolean;
    /** `<%= %>` 의 이스케이프 함수. */
    escape?: (value: unknown) => string;
    escapeFunction?: (value: unknown) => string;
    outputFunctionName?: string;
    async?: boolean;
    includer?: (originalPath: string, parsedPath?: string) => EjsIncluderResult | null | undefined;
}

export interface EjsCache {
    get(key: string): EjsTemplateFunction | undefined;
    set(key: string, value: EjsTemplateFunction): unknown;
    remove?(key: string): unknown;
    reset(): unknown;
}

const JS_IDENTIFIER = /^[a-zA-Z_$][0-9a-zA-Z_$]*$/;
const BOM = /^\uFEFF/;

const HTML_ESCAPES: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&#34;',
    "'": '&#39;',
};

function escapeXML(value?: unknown): string {
    return value === undefined || value === null
        ? ''
        : String(value).replace(/[&<>'"]/g, (char) => HTML_ESCAPES[char] ?? char);
}

const escapeRegExp = (text: string): string => text.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');

/** 자기 것인 값만 모은 새 객체. 프로토타입이 없다. */
function ownCopy(...sources: Array<object | null | undefined>): EjsData {
    const copy = Object.create(null) as EjsData;
    for (const source of sources) {
        // `Object.entries` 는 키마다 배열을 만든다. 데이터가 크고 include 가 많으면 두 배 느리다.
        for (const key of Object.keys(source ?? {})) {
            if (key !== '__proto__' && key !== 'constructor') copy[key] = (source as EjsData)[key];
        }
    }
    return copy;
}

/** JS 문자열 리터럴. 한 줄 주석 안에서도 줄이 끝나지 않는다. */
const toLiteral = (text: string): string =>
    JSON.stringify(text)
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');

const stripSemicolon = (code: string): string => code.replace(/;(\s*$)/, '$1');

const countNewlines = (text: string): number => text.split('\n').length - 1;

function assertIdentifier(name: unknown, label: string): asserts name is string {
    if (typeof name !== 'string' || !JS_IDENTIFIER.test(name)) {
        throw new Error(`${label} is not a valid JS identifier.`);
    }
}

/** 실행 오류에 파일과 주변 줄을 붙여 다시 던진다. 만든 코드가 부른다. */
function rethrow(
    error: unknown,
    source: string,
    filename: string | undefined,
    line: number,
    escapeFn: (value: unknown) => string,
): never {
    if (typeof error !== 'object' || error === null) throw error;
    const target = error as { path?: string; message?: string };
    const start = Math.max(line - 3, 0);
    const context = source
        .split('\n')
        .slice(start, line + 3)
        .map((text, i) => {
            const current = start + i + 1;
            return `${current === line ? ' >> ' : '    '}${current}| ${text}`;
        })
        .join('\n');
    const name = escapeFn(filename);
    const message = `${name || 'ejs'}:${line}\n${context}\n\n${target.message}`;
    try {
        target.path = name;
        target.message = message;
    } catch {
        // 고칠 수 없는 오류(얼린 객체, DOMException)는 원래 모습으로 던진다.
    }
    throw error;
}

function resolveInclude(name: string, filename: string, isDir?: boolean): string {
    const resolved = path.resolve(isDir ? filename : path.dirname(filename), name);
    return path.extname(name) ? resolved : `${resolved}.ejs`;
}

function findInFolders(name: string, folders: string[]): string | undefined {
    return folders
        .map((folder) => ejs.resolveInclude(name, folder, true))
        .find((candidate) => fs.existsSync(candidate));
}

function getIncludePath(name: string, options: ResolvedOptions): string | undefined {
    let found: string | undefined;
    if (/^[A-Za-z]+:\\|^\//.test(name)) {
        const relative = name.replace(/^\/*/, '');
        found = Array.isArray(options.root)
            ? findInFolders(relative, options.root)
            : ejs.resolveInclude(relative, options.root || '/', true);
    } else {
        if (options.filename) {
            const sibling = ejs.resolveInclude(name, options.filename);
            if (fs.existsSync(sibling)) found = sibling;
        }
        if (!found && Array.isArray(options.views)) found = findInFolders(name, options.views);
    }
    if (!found && typeof options.includer !== 'function') {
        throw new Error(`Could not find the include file "${options.escapeFunction(name)}"`);
    }
    return found;
}

function includeFile(name: string, parent: ResolvedOptions): EjsTemplateFunction {
    const options = ownCopy(parent) as unknown as ResolvedOptions;
    options.filename = getIncludePath(name, options);
    const replaced = ownCopy(options.includer?.(name, options.filename)) as EjsIncluderResult;
    if (replaced.filename) options.filename = replaced.filename;
    const { template } = replaced;
    if (template === undefined || template === null) return getTemplate(options);
    if (typeof template !== 'string') {
        throw new TypeError('The EJS includer must return the template as a string');
    }
    return getTemplate(options, template, template);
}

/** 캐시에 넣은 함수를 컴파일한 조건. */
interface CompiledFrom {
    options: ResolvedOptions;
    /** `includer` 가 파일 대신 준 내용. */
    replacement: string | undefined;
}
const compiledFrom = new WeakMap<EjsTemplateFunction, CompiledFrom>();

/** 함수는 `escape` 와 `context` 를 품고 있다. 옵션이 다르면 다시 컴파일해야 한다. */
function isReusable(
    cached: EjsTemplateFunction,
    options: EjsOptions,
    replacement: string | undefined,
): boolean {
    const from = compiledFrom.get(cached);
    if (!from) return true; // 앱이 직접 넣은 함수
    if (from.replacement !== replacement) return false;
    const previous = from.options as unknown as EjsData;
    // include 는 기본값을 채운 옵션을, 직접 부르면 준 그대로의 옵션을 갖고 온다.
    const current = resolveOptions(options) as unknown as EjsData;
    return Object.keys({ ...previous, ...current }).every((key) => {
        const [a, b] = [previous[key], current[key]];
        if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
        return a.length === b.length && a.every((entry, i) => entry === b[i]);
    });
}

/** 캐시에 있으면 그것을, 없으면 컴파일해서 준다. `text` 가 없으면 `filename` 에서 읽는다. */
function getTemplate(
    given: EjsOptions | ResolvedOptions,
    text?: string,
    replacement?: string,
): EjsTemplateFunction {
    const options = ownCopy(given) as EjsOptions;
    const { filename } = options;
    if (options.cache) {
        if (!filename) throw new Error('cache option requires a filename');
        const cached = ejs.cache.get(filename);
        if (cached && isReusable(cached, options, replacement)) return cached;
    }
    if (text === undefined) {
        if (!filename) throw new Error('Internal EJS error: no file name or template provided');
        text = ejs.fileLoader(filename).toString().replace(BOM, '');
    }
    const compiled = compile(text, options);
    if (options.cache && filename) {
        compiledFrom.set(compiled, { options: resolveOptions(options), replacement });
        ejs.cache.set(filename, compiled);
    }
    return compiled;
}

type ResolvedOptions = Omit<EjsOptions, 'filename'> & {
    filename?: string | undefined;
    escapeFunction: (value: unknown) => string;
    localsName: string;
    openDelimiter: string;
    closeDelimiter: string;
    delimiter: string;
};

type Mode = 'eval' | 'escaped' | 'raw' | 'comment' | 'literal';

function resolveOptions(given: EjsOptions | undefined): ResolvedOptions {
    const options = ownCopy(given) as EjsOptions;
    const defaults = ownCopy(ejs) as EjsOptions;
    return Object.assign(Object.create(null), options, {
        escapeFunction: options.escape || options.escapeFunction || escapeXML,
        openDelimiter: options.openDelimiter || defaults.openDelimiter || '<',
        closeDelimiter: options.closeDelimiter || defaults.closeDelimiter || '>',
        delimiter: options.delimiter || defaults.delimiter || '%',
        localsName: options.localsName || defaults.localsName || 'locals',
        _with: options.strict ? false : options._with,
    });
}

function buildTags({ openDelimiter: o, delimiter: d, closeDelimiter: c }: ResolvedOptions) {
    return {
        eval: o + d,
        evalSlurp: `${o + d}_`,
        escaped: `${o + d}=`,
        raw: `${o + d}-`,
        comment: `${o + d}#`,
        literalOpen: o + d + d,
        close: d + c,
        closeTrim: `-${d + c}`,
        closeSlurp: `_${d + c}`,
        literalClose: d + d + c,
    };
}

class Template {
    readonly opts: ResolvedOptions;
    templateText: string;
    /** 만든 함수의 본문. */
    source = '';
    private readonly tags: ReturnType<typeof buildTags>;
    private mode: Mode | null = null;
    private truncate = false;
    private currentLine = 1;

    constructor(text: string, options?: EjsOptions) {
        this.templateText = text;
        this.opts = resolveOptions(options);
        this.tags = buildTags(this.opts);
    }

    compile(): EjsTemplateFunction {
        const { opts } = this;
        if (!this.source) {
            const body = this.generateBody();
            this.source = this.wrapBody(body);
        }
        const render = this.createFunction(this.withDebugInfo(this.source));

        const template: EjsTemplateFunction = (data) => {
            const include = (name: string, includeData?: EjsData) =>
                includeFile(name, opts)(ownCopy(data, includeData));
            const locals =
                opts.unsafePrototypeLocals && data ? data : ownCopy(data as EjsData | undefined);
            return render.apply(opts.context, [locals, opts.escapeFunction, include, rethrow]);
        };
        if (opts.filename) {
            const name = path.basename(opts.filename, path.extname(opts.filename));
            // 서술자도 `Object.prototype` 의 `get`/`set` 을 물려받는다.
            const descriptor = Object.assign(Object.create(null), {
                value: name,
                configurable: true,
            });
            Object.defineProperty(template, 'name', descriptor);
        }
        return template;
    }

    /** 출력 변수와 locals 를 여는 코드로 본문을 감싼다. */
    private wrapBody(body: string): string {
        const { opts } = this;
        let source =
            '  var __output = "";\n' +
            '  function __append(s) { if (s !== undefined && s !== null) __output += s }\n';
        if (opts.outputFunctionName) {
            assertIdentifier(opts.outputFunctionName, 'outputFunctionName');
            source += `  var ${opts.outputFunctionName} = __append;\n`;
        }
        assertIdentifier(opts.localsName, 'localsName');
        if (opts.destructuredLocals?.length) {
            const names = Array.from(opts.destructuredLocals, (name, i) => {
                assertIdentifier(name, `destructuredLocals[${i}]`);
                return `${name} = __locals.${name}`;
            });
            source += `  var __locals = (${opts.localsName} || {}),\n${names.join(',\n  ')};\n`;
        }
        const useWith = opts._with !== false;
        if (useWith) source += `  with (${opts.localsName} || {}) {\n`;
        source += body;
        if (useWith) source += '  }\n';
        return `${source}  return __output;\n`;
    }

    private withDebugInfo(source: string): string {
        const { opts } = this;
        const filename = opts.filename ? toLiteral(opts.filename) : 'undefined';
        const debug = opts.compileDebug !== false;
        let code = source;
        if (debug) {
            code =
                'var __line = 1\n' +
                `  , __lines = ${toLiteral(this.templateText)}\n` +
                `  , __filename = ${filename};\n` +
                `try {\n${source}} catch (e) {\n` +
                '  rethrow(e, __lines, __filename, __line, escapeFn);\n}\n';
        }
        if (opts.strict) code = `"use strict";\n${code}`;
        if (opts.debug) log.Debug('Compiled EJS source', { source: code });
        if (debug && opts.filename) code += `\n//# sourceURL=${filename}\n`;
        return code;
    }

    private createFunction(code: string): (...args: unknown[]) => unknown {
        const { opts } = this;
        // 템플릿을 함수로 바꾸는 것이 이 엔진의 일이다. 들어오는 글자는 템플릿과, 검사를 거친 식별자뿐이다.
        const constructor = opts.async
            ? (Object.getPrototypeOf(async () => {}).constructor as FunctionConstructor)
            : Function;
        try {
            return new constructor(`${opts.localsName}, escapeFn, include, rethrow`, code) as (
                ...args: unknown[]
            ) => unknown;
        } catch (error) {
            if (error instanceof SyntaxError) {
                if (opts.filename) error.message += ` in ${opts.filename}`;
                error.message +=
                    ' while compiling ejs\n\n' +
                    'If the above error is not helpful, you may want to try EJS-Lint:\n' +
                    'https://github.com/RyanZim/EJS-Lint';
                if (!opts.async) {
                    error.message +=
                        '\nOr, if you meant to create an async function, pass `async: true` as an option.';
                }
            }
            throw error;
        }
    }

    private generateBody(): string {
        const { tags } = this;
        if (this.opts.rmWhitespace) {
            this.templateText = this.templateText
                .replace(/[\r\n]+/g, '\n')
                .replace(/^\s+|\s+$/gm, '');
        }
        this.templateText = this.templateText
            .replace(
                new RegExp(`[ \\t]*${escapeRegExp(tags.evalSlurp)}`, 'g'),
                () => tags.evalSlurp,
            )
            .replace(
                new RegExp(`${escapeRegExp(tags.closeSlurp)}[ \\t]*`, 'g'),
                () => tags.closeSlurp,
            );

        const parts = this.splitByTags();
        const closers = [tags.close, tags.closeTrim, tags.closeSlurp];
        return parts
            .map((part, i) => {
                const opens = part.startsWith(tags.eval) && !part.startsWith(tags.literalOpen);
                if (opens && !closers.includes(parts[i + 2] ?? '')) {
                    throw new Error(`Could not find matching close tag for "${part}".`);
                }
                return this.convert(part);
            })
            .join('');
    }

    /** 태그와 그 사이의 글자로 나눈다. 긴 태그가 먼저 맞아야 한다. */
    private splitByTags(): string[] {
        const { tags } = this;
        const pattern = [
            tags.literalOpen,
            tags.literalClose,
            tags.escaped,
            tags.raw,
            tags.evalSlurp,
            tags.comment,
            tags.eval,
            tags.close,
            tags.closeTrim,
            tags.closeSlurp,
        ]
            .map(escapeRegExp)
            .join('|');
        return this.templateText.split(new RegExp(`(${pattern})`)).filter(Boolean);
    }

    /** 조각 하나를 코드로 바꾼다. 태그면 모드를 바꾼다. */
    private convert(part: string): string {
        const { tags } = this;
        let code = '';
        switch (part) {
            case tags.eval:
            case tags.evalSlurp:
                this.mode = 'eval';
                break;
            case tags.escaped:
                this.mode = 'escaped';
                break;
            case tags.raw:
                this.mode = 'raw';
                break;
            case tags.comment:
                this.mode = 'comment';
                break;
            case tags.literalOpen:
                this.mode = 'literal';
                code = this.append(tags.eval);
                break;
            case tags.literalClose:
                this.mode = 'literal';
                code = this.append(tags.close);
                break;
            case tags.close:
            case tags.closeTrim:
            case tags.closeSlurp:
                if (this.mode === 'literal') code = this.appendText(part);
                this.mode = null;
                this.truncate = part.startsWith('-') || part.startsWith('_');
                break;
            default:
                code = this.convertContent(part);
        }
        const newlines = countNewlines(part);
        if (this.opts.compileDebug !== false && newlines) {
            this.currentLine += newlines;
            code += `    ; __line = ${this.currentLine}\n`;
        }
        return code;
    }

    private convertContent(part: string): string {
        if (this.mode === 'comment') return '';
        if (this.mode === null || this.mode === 'literal') return this.appendText(part);
        // 줄 주석이 뒤에 붙는 코드를 삼키지 않게 한다.
        const code = part.lastIndexOf('//') > part.lastIndexOf('\n') ? `${part}\n` : part;
        if (this.mode === 'eval') return `    ; ${code}\n`;
        const expression = stripSemicolon(code);
        return this.mode === 'escaped'
            ? `    ; __append(escapeFn(${expression}))\n`
            : `    ; __append(${expression})\n`;
    }

    private append(text: string): string {
        return `    ; __append(${toLiteral(text)})\n`;
    }

    /** 태그 밖의 글자. `-%>` 와 `_%>` 바로 뒤의 줄바꿈 하나는 뺀다. */
    private appendText(text: string): string {
        const kept = this.truncate ? text.replace(/^(?:\r\n|\r|\n)/, '') : text;
        this.truncate = false;
        return kept ? this.append(kept) : '';
    }
}

function compile(template: string, options?: EjsOptions): EjsTemplateFunction {
    const { scope, ...rest } = ownCopy(options) as EjsOptions;
    if (scope) {
        log.Warn('The EJS `scope` option is deprecated, use `context`');
        rest.context ||= scope;
    }
    return new Template(template, rest).compile();
}

function render(template: string, data?: any, options?: EjsOptions): any {
    if (typeof template !== 'string') throw new TypeError('The EJS template must be a string');
    return getTemplate(options ?? {}, template)(data);
}

/** 콜백은 거짓 값을 성공으로 읽는다. */
const toError = (thrown: unknown): Error =>
    (thrown as Error) || new Error(`The template threw ${String(thrown)}`);

type RenderFileArgs =
    | []
    | [data: object | null | undefined]
    | [data: object | null | undefined, options: EjsOptions | null | undefined];

/** 콜백이 없으면 약속을 준다. 옵션이 없으면 `data.settings` 의 `views` 와 `view cache` 를 쓴다. */
function renderFile(filename: string, ...args: RenderFileArgs): Promise<string>;
function renderFile(filename: string, ...args: [...RenderFileArgs, EjsCallback]): void;
function renderFile(filename: string, ...args: unknown[]): Promise<string> | void {
    const callback =
        typeof args[args.length - 1] === 'function' ? (args.pop() as EjsCallback) : undefined;
    const data = (args[0] ?? {}) as EjsData;
    const options = ownCopy(args.length > 1 ? (args[1] as EjsOptions) : optionsFromSettings(data), {
        filename,
    }) as EjsOptions;

    if (!callback) {
        return new ejs.promiseImpl<string>((resolve) => {
            resolve(getTemplate(options)(data));
        });
    }
    let html: string;
    try {
        html = getTemplate(options)(data);
    } catch (error) {
        callback(toError(error));
        return;
    }
    callback(null, html);
}

function optionsFromSettings(data: EjsData): EjsOptions {
    if (!Object.prototype.hasOwnProperty.call(data, 'settings')) return {};
    const settings = ownCopy(data.settings as object | undefined);
    const options: EjsOptions = {};
    if (settings.views) options.views = settings.views as string[];
    if (settings['view cache']) options.cache = true;
    return options;
}

function createMemoryCache(): EjsCache {
    const entries = new Map<string, EjsTemplateFunction>();
    return {
        get: (key) => entries.get(key),
        set: (key, value) => entries.set(key, value),
        remove: (key) => entries.delete(key),
        reset: () => entries.clear(),
    };
}

export interface Ejs {
    /** 바꿀 수 있다(예: LRU). */
    cache: EjsCache;
    /** 파일을 읽는 함수. 바꿀 수 있다. */
    fileLoader: (filename: string) => string | Buffer;
    localsName: string;
    promiseImpl: PromiseConstructor;
    /** 모든 템플릿의 기본 구분자. */
    delimiter?: string;
    openDelimiter?: string;
    closeDelimiter?: string;
    resolveInclude: (name: string, filename: string, isDir?: boolean) => string;
    compile: typeof compile;
    render: typeof render;
    renderFile: typeof renderFile;
    /** Express 가 엔진을 찾는 이름. */
    __express: typeof renderFile;
    Template: typeof Template;
    escapeXML: typeof escapeXML;
    clearCache: () => void;
}

export const ejs: Ejs = {
    cache: createMemoryCache(),
    fileLoader: fs.readFileSync,
    localsName: 'locals',
    promiseImpl: Promise,
    resolveInclude,
    compile,
    render,
    renderFile,
    __express: renderFile,
    Template,
    escapeXML,
    clearCache: () => {
        ejs.cache.reset();
    },
};

/**
 * `app.engine('ejs', ejsViewEngine(app))` 로 등록한다. `views`·`view cache`·`view options` 를 **앱에서**
 * 읽는다. `res.render(view, req.query)` 처럼 요청이 `settings` 를 채워도 옵션이 되지 않는다.
 *
 * 마운트한 하위 앱은 이 엔진을 물려받는다. `views` 는 Express 가 `this` 로 주는 View 에서 읽어 하위 앱의 것을
 * 쓰지만, 나머지 둘은 `app` 의 것이다. 하위 앱에 따로 두려면 그 앱에도 등록한다.
 */
export function ejsViewEngine(app: Application) {
    return function (
        this: { root?: string | string[] } | undefined,
        filename: string,
        data: object,
        callback: EjsCallback,
    ): void {
        const options: EjsOptions = {
            views: this?.root ?? app.get('views'),
            cache: app.enabled('view cache'),
            ...app.get('view options'),
        };
        renderFile(filename, data, options, (error, html: unknown) => {
            if (error || !(html instanceof Promise)) return callback(error, html as string);
            // 콜백이 던진 오류가 약속 안에 갇히지 않게 밖에서 부른다.
            html.then(
                (text: string) => process.nextTick(callback, null, text),
                (reason: unknown) => process.nextTick(callback, toError(reason)),
            );
        });
    };
}
