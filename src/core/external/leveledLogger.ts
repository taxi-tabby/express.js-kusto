import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import type { Writable } from 'node:stream';
import { isNativeError } from 'node:util/types';
import { formatTimestamp } from './logFile';

// winston 의 트랜스포트가 읽는 심볼(triple-beam 패키지와 같다).
const LEVEL = Symbol.for('level');
const MESSAGE = Symbol.for('message');
const SPLAT = Symbol.for('splat');

/** 로그 한 건. 메타의 속성은 그대로 펼쳐진다. */
export interface LogRecord {
    timestamp: string;
    level: string;
    message: unknown;
    stack?: unknown;
    [key: string]: unknown;
}

/** 완성된 줄을 받는 출력. */
export interface LogSink {
    readonly name: string;
    /** 이 레벨까지 쓴다. 실행 중에 바꿔도 된다. */
    level: string;
    silent: boolean;
    /** 지정하면 그 종류의 비정상 종료 기록만, 레벨과 상관없이 받는다. */
    readonly only?: CrashKind;
    /** 쓰지 못했으면 false. */
    write(line: string): boolean;
    /** 모아 둔 줄을 쓴다. 쓰지 못했으면 false. */
    flush?(): boolean;
    close?(): void;
}

/** 로거에 더한 스트림. winston 의 트랜스포트는 자기 레벨을 갖는다. */
export type LogStream = Writable & { level?: string; silent?: boolean };

export type CrashKind = 'uncaughtException' | 'unhandledRejection';

export interface LeveledLoggerOptions<L extends string> {
    /** 레벨 이름과 순위. 작을수록 중요하다. */
    levels: Readonly<Record<L, number>>;
    level: string;
    sinks: LogSink[];
    format: (record: LogRecord) => string;
}

export type LogMethod<R> = (message?: unknown, ...meta: unknown[]) => R;

/** 레벨마다 `Info(...)` 와 `isInfoEnabled()` 가 있는 로거. */
export type LoggerWithLevels<L extends string> = LeveledLogger<L> & {
    [K in L]: LogMethod<LoggerWithLevels<L>>;
} & { [K in L as `is${Capitalize<K>}Enabled`]: () => boolean };

type Meta = Record<string, unknown>;

const isObject = (value: unknown): value is Meta => typeof value === 'object' && value !== null;

/** 다른 realm(jest, vm)의 Error 는 instanceof 로 알아볼 수 없다. */
const isError = (value: unknown): value is Error & Meta =>
    value instanceof Error || isNativeError(value);

/** 스트림의 상태. readable-stream 3 으로 만든 winston 의 트랜스포트에는 공개 속성이 없다. */
function streamState(stream: Writable): { objectMode?: boolean; ending?: boolean } {
    return (stream as { _writableState?: object })._writableState ?? {};
}

/** 열거 가능한 속성을 옮긴다. 읽다가 던지는 getter 하나 때문에 로그를 잃지 않는다. */
function copyInto(target: Meta, source: object): void {
    for (const key of Object.keys(source)) {
        try {
            target[key] = (source as Meta)[key];
        } catch (err) {
            target[key] = `[Getter threw: ${(err as Error)?.message ?? 'error'}]`;
        }
    }
}

/** Error 의 stack 과 cause 는 열거되지 않으므로 따로 옮긴다. */
function copyErrorFields(target: Meta, source: Meta): void {
    if (source.stack) target.stack = source.stack;
    if (source.cause) target.cause = source.cause;
}

/**
 * 레벨 메서드의 인자를 레코드로 만든다. 넘어온 객체는 고치지 않는다.
 * - `(메시지)`, `({ message, ...메타 })`, `(Error)`
 * - `(메시지, 메타)`, `(메시지, Error)`: Error 의 메시지를 뒤에 붙이고 stack 을 싣는다.
 *   객체가 아닌 메타는 버린다.
 */
function toRecord(level: string, args: readonly unknown[], bound: Meta): LogRecord {
    const [first, meta] = args;
    const record: Meta = {};
    copyInto(record, bound);

    if (args.length >= 2) {
        if (isObject(meta)) {
            copyInto(record, meta);
            copyErrorFields(record, meta);
        }
        record.message = isObject(meta) && meta.message ? `${first} ${meta.message}` : first;
    } else if (!isError(first) && isObject(first) && first.message) {
        copyInto(record, first);
        copyErrorFields(record, first);
        record.message = first.message;
    } else {
        record.message = args.length === 0 ? '' : first;
    }

    if (isError(record.message)) {
        const error = record.message;
        copyInto(record, error);
        copyErrorFields(record, error);
        record.message = error.message;
    }
    record.level = level;
    record.timestamp = formatTimestamp(new Date());
    return record as LogRecord;
}

/** V8 stack 문자열의 각 줄을 위치 정보로 바꾼다. */
function parseStack(stack: unknown): Meta[] {
    if (typeof stack !== 'string') return [];
    return stack.split('\n').flatMap((text) => {
        const frame = /^\s*at (?:(.+?) \()?(.+?)\)?$/.exec(text);
        if (!frame) return [];
        const name = frame[1] ?? null;
        const place = /^(.*?):(\d+)(?::(\d+))?$/.exec(frame[2]!);
        return [
            {
                column: place?.[3] ? Number(place[3]) : null,
                file: place ? place[1]! : null,
                function: name,
                line: place ? Number(place[2]) : null,
                method: name?.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : null,
                native: frame[2] === 'native',
            },
        ];
    });
}

function crashInfo(kind: CrashKind, reason: unknown): Meta {
    const error = isObject(reason) ? reason : null;
    const message = typeof reason === 'string' ? reason : error?.message;
    return {
        error: reason,
        message: `${kind}: ${message || '(no error message)'}\n${error?.stack || '  No stack trace'}`,
        ...(error?.stack ? { stack: error.stack } : {}),
        [kind === 'uncaughtException' ? 'exception' : 'rejection']: true,
        date: new Date().toString(),
        process: {
            pid: process.pid,
            uid: process.getuid?.() ?? null,
            gid: process.getgid?.() ?? null,
            cwd: process.cwd(),
            execPath: process.execPath,
            version: process.version,
            argv: process.argv,
            memoryUsage: process.memoryUsage(),
        },
        os: { loadavg: os.loadavg(), uptime: os.uptime() },
        trace: parseStack(error?.stack),
    };
}

/**
 * 레벨이 있는 로거. 레코드를 만들어 한 줄로 바꾸고 출력들에 나눠 준다.
 * 로그 호출은 던지지 않는다. 실패는 `error` 이벤트로 알린다.
 */
export class LeveledLogger<L extends string> extends EventEmitter {
    readonly levels: Readonly<Record<L, number>>;
    /** 자기 레벨이 없는 스트림({@link add})에 적용하는 레벨. */
    level: string;
    silent = false;
    /** 모든 로그에 붙일 메타. */
    defaultMeta: Meta | null = null;

    private readonly sinks: LogSink[];
    private readonly format: (record: LogRecord) => string;
    private readonly streams: LogStream[] = [];
    private readonly bound: Meta = {};
    private readonly onException = (err: unknown): void => this.crash('uncaughtException', err);
    private readonly onRejection = (err: unknown): void => this.crash('unhandledRejection', err);

    private constructor(options: LeveledLoggerOptions<L>) {
        super();
        this.levels = options.levels;
        this.level = options.level;
        this.sinks = options.sinks;
        this.format = options.format;
    }

    static create<L extends string>(options: LeveledLoggerOptions<L>): LoggerWithLevels<L> {
        const logger = new LeveledLogger<L>(options);
        const methods: Record<string, unknown> = {};
        for (const level of Object.keys(options.levels) as L[]) {
            // child 에서 부르면 this 가 child 다. 떼어내 부르면 원래 로거를 쓴다.
            methods[level] = function (this: LeveledLogger<L> | undefined, ...args: unknown[]) {
                const target = this instanceof LeveledLogger ? this : logger;
                target.dispatch(level, args);
                return target;
            };
            methods[`is${level.charAt(0).toUpperCase()}${level.slice(1)}Enabled`] = () =>
                logger.isLevelEnabled(level);
        }
        return Object.assign(logger, methods) as LoggerWithLevels<L>;
    }

    /** `log('Info', 메시지, 메타)` 또는 `log({ level, message, ...메타 })`. */
    log(level: L | (string & {}) | ({ level: string } & Meta), ...args: unknown[]): this {
        if (typeof level === 'string') this.dispatch(level, args);
        else this.dispatch(level.level, [level]);
        return this;
    }

    /** 모든 로그에 `meta` 를 덧붙이는 로거. 출력은 함께 쓴다. */
    child(meta: Meta): this {
        return Object.create(this, { bound: { value: { ...this.bound, ...meta } } }) as this;
    }

    isLevelEnabled(level: string): boolean {
        return (
            this.sinks.some((sink) => !sink.silent && this.accepts(sink, level)) ||
            this.streams.some((stream) => this.allows(this.levelOf(stream), level))
        );
    }

    /** 내장 출력과 {@link add} 한 스트림. 내장 출력의 `level` 과 `silent` 는 바꿀 수 있다. */
    get transports(): (LogSink | LogStream)[] {
        return [...this.sinks, ...this.streams];
    }

    /**
     * 출력을 더한다. winston 3 의 트랜스포트(`winston-transport` 를 상속한 것)를 그대로 쓸 수 있고,
     * objectMode 인 Writable 이면 된다. 받는 값은 {@link LogRecord} 이고 완성된 줄은
     * `info[Symbol.for('message')]` 에 있다. 이 값은 민감정보를 가리기 전의 메타를 담고 있다.
     */
    add(stream: Writable): this {
        if (!stream || !(stream.writableObjectMode ?? streamState(stream).objectMode)) {
            throw new Error('Log transports must be Writable streams in objectMode');
        }
        this.streams.push(stream);
        stream.on('error', (err) => this.emit('error', err, stream));
        // winston 의 트랜스포트는 이 이벤트로 부모의 레벨 표를 얻고, unpipe 에서 정리한다.
        stream.emit('pipe', this);
        return this;
    }

    /** 스트림이나 내장 출력을 뗀다. */
    remove(output: LogSink | Writable): this {
        const sink = this.sinks.indexOf(output as LogSink);
        if (sink !== -1) this.sinks.splice(sink, 1)[0]!.close?.();

        const stream = output as Writable;
        const index = this.streams.indexOf(stream);
        if (index !== -1) {
            this.streams.splice(index, 1);
            stream.emit('unpipe', this);
        }
        return this;
    }

    /** 처리하지 않은 예외와 거부를 기록한다. 프로세스는 계속 돈다. `exit` 에서는 남은 줄을 쓴다. */
    watchProcess(onExit: () => void): this {
        process.on('uncaughtException', this.onException);
        process.on('unhandledRejection', this.onRejection);
        process.on('exit', onExit);
        return this;
    }

    flush(): boolean {
        return this.sinks.map((sink) => sink.flush?.() ?? true).every(Boolean);
    }

    /** 남은 로그를 쓰고 더한 스트림을 끝낸 뒤 `finish` 를 알린다. */
    end(callback?: () => void): this {
        if (callback) this.once('finish', callback);
        this.flush();
        const streams = this.streams.splice(0).filter((stream) => !stream.destroyed);
        let waiting = streams.length + 1;
        const done = (): void => {
            if (--waiting === 0) this.emit('finish');
        };
        for (const stream of streams) {
            let called = false;
            const once = (): void => {
                if (!called) done();
                called = true;
            };
            stream.once('finish', once).once('error', once).once('close', once);
            stream.end();
        }
        setImmediate(done);
        return this;
    }

    /** 파일을 놓고, 더한 스트림을 떼고, 예외 기록을 멈춘다. */
    close(): this {
        process.off('uncaughtException', this.onException);
        process.off('unhandledRejection', this.onRejection);
        [...this.streams].forEach((stream) => this.remove(stream));
        this.sinks.forEach((sink) => sink.close?.());
        this.emit('close');
        return this;
    }

    private levelOf(stream: LogStream): string {
        return stream.level ?? this.level;
    }

    private allows(limit: string, level: string): boolean {
        return this.levels[limit as L] >= this.levels[level as L];
    }

    private accepts(sink: LogSink, level: string, kind?: CrashKind): boolean {
        return sink.only ? sink.only === kind : this.allows(sink.level, level);
    }

    /** 한 곳에라도 썼으면 true. */
    private dispatch(level: string, args: readonly unknown[], kind?: CrashKind): boolean {
        if (this.silent) return true;
        try {
            if (typeof this.levels[level as L] !== 'number') {
                throw new Error(`Unknown log level '${level}'`);
            }
            const sinks = this.sinks.filter(
                (sink) => !sink.silent && this.accepts(sink, level, kind),
            );
            if (sinks.length === 0 && this.streams.length === 0) return false;

            const record = toRecord(level, args, { ...this.defaultMeta, ...this.bound });
            const line = this.format(record);
            const written = sinks.filter(
                (sink) => sink.write(line) && (!kind || sink.flush?.() !== false),
            );
            for (const stream of this.streams) {
                if (stream.destroyed || streamState(stream).ending) continue;
                stream.write({
                    ...record,
                    [LEVEL]: level,
                    [MESSAGE]: line,
                    ...(args.length > 1 && { [SPLAT]: args.slice(1) }),
                });
            }
            return written.length > 0;
        } catch (err) {
            this.emit('error', err);
            return false;
        }
    }

    private crash(kind: CrashKind, reason: unknown): void {
        let info: Meta;
        try {
            info = crashInfo(kind, reason);
        } catch {
            info = { message: `${kind}: (unreadable error)` };
        }
        // 콘솔도 꺼져 있고 파일에도 못 쓰면 흔적이 남지 않으므로 stderr 에 남긴다.
        if (!this.dispatch('error', [info], kind)) {
            process.stderr.write(`${String(info.message)}\n`);
        }
    }
}
