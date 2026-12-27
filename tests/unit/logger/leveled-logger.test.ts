import { Writable } from 'node:stream';
import * as vm from 'node:vm';
import { LeveledLogger, type LogRecord, type LogSink } from '@ext/leveledLogger';

const LEVELS = { Error: 0, Warn: 1, Info: 2, Debug: 3 } as const;

function setup(level: keyof typeof LEVELS = 'Debug') {
    const lines: string[] = [];
    const sink: LogSink = {
        name: 'memory',
        level,
        silent: false,
        write: (line) => {
            lines.push(line);
            return true;
        },
    };
    const records: LogRecord[] = [];
    const log = LeveledLogger.create({
        levels: LEVELS,
        level: 'Debug',
        sinks: [sink],
        format: (record) => {
            const { timestamp: _timestamp, ...rest } = record;
            records.push(rest as LogRecord);
            return String(record.message);
        },
    });
    return { log, sink, lines, last: () => records[records.length - 1]! };
}

describe('레코드', () => {
    it('메시지와 메타를 합친다', () => {
        const { log, last } = setup();
        log.Info('hello', { a: 1, level: 'x' });
        expect(last()).toEqual({ level: 'Info', message: 'hello', a: 1 });
    });

    it('% 가 든 메시지도 메타를 잃지 않는다', () => {
        const { log, last } = setup();
        log.Info('GET /a%d0', { a: 1 });
        expect(last()).toMatchObject({ message: 'GET /a%d0', a: 1 });
    });

    it.each([
        ['Error 하나', (err: Error) => [err], 'boom'],
        ['메시지와 Error', (err: Error) => ['failed', err], 'failed boom'],
    ])('%s: 메시지, stack, cause, 추가 속성을 담는다', (_label, args, message) => {
        const { log, last } = setup();
        const cause = new Error('root');
        const err = Object.assign(new Error('boom'), { code: 'E1' });
        Object.defineProperty(err, 'cause', { value: cause, enumerable: false });
        log.Error(...args(err));
        expect(last()).toEqual({ level: 'Error', message, stack: err.stack, cause, code: 'E1' });
    });

    it('메시지가 빈 Error 도 stack 을 남긴다', () => {
        const { log, last } = setup();
        const err = new Error('');
        log.Error(err);
        expect(last()).toMatchObject({ message: '', stack: err.stack });
    });

    it('다른 realm 의 Error 와 message 가 getter 인 객체도 메시지를 남긴다', () => {
        const { log, last } = setup();
        const foreign = vm.runInNewContext('new TypeError("far")');
        log.Error(foreign);
        expect(last()).toMatchObject({ message: 'far', stack: foreign.stack });
        class Problem {
            code = 1;
            get message() {
                return 'got';
            }
        }
        log.Error(new Problem());
        expect(last()).toMatchObject({ message: 'got', code: 1 });
    });

    it('defaultMeta 를 모든 로그에 붙인다', () => {
        const { log, last } = setup();
        log.defaultMeta = { service: 'api', a: 0 };
        log.child({ b: 1 }).Info('m', { a: 1 });
        expect(last()).toEqual({ level: 'Info', message: 'm', service: 'api', a: 1, b: 1 });
    });

    it('모르는 레벨은 쓰지 않고 error 로 알린다', () => {
        const { log, lines } = setup();
        const onError = jest.fn();
        log.on('error', onError);
        const level: string = 'info';
        log.log(level, 'm');
        expect(lines).toEqual([]);
        expect(onError.mock.calls[0][0].message).toContain("'info'");
    });

    it('넘긴 객체를 고치지 않는다', () => {
        const { log } = setup();
        const info = Object.freeze({ message: 'm', a: 1 });
        const meta = Object.freeze({ b: 1 });
        log.Info(info);
        log.Info('x', meta);
        expect(info).toEqual({ message: 'm', a: 1 });
    });

    it('읽다가 던지는 메타가 있어도 던지지 않고 나머지를 남긴다', () => {
        const { log, last } = setup();
        log.Info('x', {
            a: 1,
            get bad() {
                throw new Error('nope');
            },
        });
        expect(last()).toMatchObject({ message: 'x', a: 1, bad: '[Getter threw: nope]' });
    });

    it('log(level, ...) 와 log({ level, message }) 를 지원하고 체이닝된다', () => {
        const { log, last } = setup();
        expect(log.log('Warn', 'm', { a: 1 }).Info('n')).toBe(log);
        log.log({ level: 'Warn', message: 'o', b: 2 });
        expect(last()).toEqual({ level: 'Warn', message: 'o', b: 2 });
    });

    it('child 는 메타를 덧붙이고 호출의 메타가 이긴다', () => {
        const { log, last } = setup();
        log.child({ a: 1, b: 1 }).child({ b: 2, c: 2 }).Info('m', { c: 3 });
        expect(last()).toEqual({ level: 'Info', message: 'm', a: 1, b: 2, c: 3 });
    });

    it('메서드를 떼어내 불러도 동작한다', () => {
        const { log, lines } = setup();
        const { Info } = log;
        Info('m');
        expect(lines).toEqual(['m']);
    });
});

describe('레벨', () => {
    it('출력마다 자기 레벨로 거르고, 바꾸면 바로 적용된다', () => {
        const { log, sink, lines } = setup('Warn');
        log.Info('1');
        log.Warn('2');
        expect(log.isInfoEnabled()).toBe(false);
        log.transports[0]!.level = 'Info';
        expect(sink.level).toBe('Info');
        expect(log.isLevelEnabled('Info')).toBe(true);
        log.Info('3');
        sink.silent = true;
        log.Error('4');
        sink.silent = false;
        log.silent = true;
        log.Error('5');
        expect(lines).toEqual(['2', '3']);
    });
});

describe('add / remove', () => {
    it('winston 트랜스포트처럼 만든 스트림에 레코드와 완성된 줄을 준다', async () => {
        const { log } = setup();
        const got: any[] = [];
        const stream = new Writable({
            objectMode: true,
            write: (info, _enc, done) => {
                got.push(info);
                done();
            },
        });
        const piped = jest.fn();
        const unpiped = jest.fn();
        stream.on('pipe', piped).on('unpipe', unpiped);

        log.add(stream).Info('m', { a: 1 });
        expect(piped).toHaveBeenCalledWith(log);
        expect(log.levels).toBe(LEVELS);
        expect(got[0]).toMatchObject({ level: 'Info', message: 'm', a: 1 });
        expect(got[0][Symbol.for('level')]).toBe('Info');
        expect(got[0][Symbol.for('message')]).toBe('m');
        expect(got[0][Symbol.for('splat')]).toEqual([{ a: 1 }]);

        log.remove(stream).Info('n');
        expect(unpiped).toHaveBeenCalledWith(log);
        expect(got).toHaveLength(1);
    });

    it('스트림 오류는 로거의 error 이벤트가 된다', async () => {
        const { log, lines } = setup();
        const onError = jest.fn();
        log.on('error', onError);
        log.add(
            new Writable({ objectMode: true, write: (_i, _e, done) => done(new Error('down')) }),
        );
        log.Info('m');
        await new Promise((resolve) => setImmediate(resolve));
        log.Info('n');
        expect(onError.mock.calls[0][0].message).toBe('down');
        expect(lines).toEqual(['m', 'n']);
    });

    it('readable-stream 3 으로 만든 스트림(winston-transport)도 받는다', () => {
        const { log } = setup();
        const got: string[] = [];
        // readable-stream 3 에는 writableObjectMode 와 writableEnded 가 없다.
        const stream = Object.defineProperties(
            new Writable({
                objectMode: true,
                write: (info, _enc, done) => (got.push(info.message), done()),
            }),
            { writableObjectMode: { value: undefined }, writableEnded: { value: undefined } },
        );
        const onError = jest.fn();
        log.on('error', onError);
        log.add(stream).Info('m');
        stream.end();
        log.Info('n');
        expect(got).toEqual(['m']);
        expect(onError).not.toHaveBeenCalled();
    });

    it('내장 출력도 뗄 수 있다', () => {
        const { log, lines } = setup();
        log.remove(log.transports[0]!).Info('m');
        expect(lines).toEqual([]);
    });

    it('objectMode 가 아니면 거절한다', () => {
        expect(() => setup().log.add(new Writable())).toThrow(/objectMode/);
    });

    it('end 는 스트림이 끝난 뒤 finish 를 알린다', async () => {
        const { log } = setup();
        const order: string[] = [];
        log.add(
            new Writable({
                objectMode: true,
                write: (_i, _e, done) => done(),
                final: (done) => setTimeout(() => (order.push('stream'), done()), 10),
            }),
        );
        await new Promise<void>((resolve) => {
            log.on('finish', () => (order.push('logger'), resolve()));
            log.end();
        });
        expect(order).toEqual(['stream', 'logger']);
    });
});

describe('watchProcess', () => {
    it('close 하면 process 에 건 리스너를 모두 뗀다', () => {
        const events = ['uncaughtException', 'unhandledRejection', 'beforeExit', 'exit'];
        const counts = () => events.map((event) => process.listenerCount(event));
        const before = counts();
        const { log } = setup();
        log.watchProcess(() => undefined);
        expect(counts()).toEqual(before.map((count) => count + 1));
        log.close();
        log.close();
        expect(counts()).toEqual(before);
    });
});
