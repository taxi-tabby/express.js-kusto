import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
    ensureDirectory,
    LogFile,
    parseLogSize,
    parseLogRetention,
    type LogFileOptions,
} from '@ext/logFile';

let dir: string;
let now: Date;
let errors: Error[];
let open: LogFile[];

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-logfile-'));
    now = new Date(2026, 11, 27, 10, 0, 0);
    errors = [];
    open = [];
});

afterEach(() => {
    open.forEach((file) => file.close());
    fs.rmSync(dir, { recursive: true, force: true });
});

function daily(options: Partial<LogFileOptions> = {}): LogFile {
    const file = new LogFile({
        dirname: dir,
        filename: '%DATE%.log',
        onError: (err) => errors.push(err),
        now: () => now,
        ...options,
    });
    open.push(file);
    return file;
}

const list = (): string[] => fs.readdirSync(dir).sort();
const read = (name: string): string => fs.readFileSync(path.join(dir, name), 'utf8');
const gunzip = (name: string): string =>
    zlib.gunzipSync(fs.readFileSync(path.join(dir, name))).toString();
const put = (name: string, content = 'x'): void => fs.writeFileSync(path.join(dir, name), content);

async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timeout: ${list().join(', ')}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

describe('쓰기', () => {
    it('첫 줄을 쓰기 전에는 파일을 만들지 않는다', () => {
        daily();
        expect(list()).toEqual([]);
    });

    it('틱의 첫 줄은 바로 쓰고, 이어지는 줄은 모아 순서대로 쓴다', async () => {
        const file = daily();
        file.write('a\n');
        // 같은 틱에 프로세스가 강제로 끝나도 남아야 한다.
        expect(read('2026-12-27.log')).toBe('a\n');
        file.write('한글\n');
        file.write('b\n');
        expect(read('2026-12-27.log')).toBe('a\n');
        await until(() => read('2026-12-27.log') === 'a\n한글\nb\n');
    });

    it('sync 이면 바로 쓴다', () => {
        const file = daily();
        file.write('a\n');
        file.sync = true;
        file.write('b\n');
        expect(read('2026-12-27.log')).toBe('a\nb\n');
    });

    it('모인 양이 많으면 틱이 끝나기 전에 쓴다', () => {
        const file = daily();
        for (let i = 0; i < 100; i++) file.write('x'.repeat(1023) + '\n');
        expect(read('2026-12-27.log').length).toBeGreaterThan(60_000);
    });

    it('있는 파일에 이어 쓰고, 닫은 뒤에도 다시 쓸 수 있다', () => {
        put('2026-12-27.log', 'old\n');
        const file = daily();
        file.write('a\n');
        file.close();
        file.write('b\n');
        file.flush();
        expect(read('2026-12-27.log')).toBe('old\na\nb\n');
    });

    it('%DATE% 가 없으면 나누지 않는다', () => {
        const file = daily({ filename: 'exceptions.log', maxSize: 1 });
        file.write('a\n');
        file.flush();
        now = new Date(2027, 0, 5);
        file.write('b\n');
        file.flush();
        expect(list()).toEqual(['exceptions.log']);
        expect(read('exceptions.log')).toBe('a\nb\n');
    });

    it('쓰지 못하면 한 번만 알리고, 고쳐지면 다시 쓴다', () => {
        const target = path.join(dir, 'sub');
        fs.writeFileSync(target, 'not a directory');
        const file = daily({ dirname: target });
        file.write('a\n');
        file.write('b\n');
        expect(file.flush()).toBe(false);
        expect(errors).toHaveLength(1);

        fs.unlinkSync(target);
        file.write('c\n');
        expect(file.flush()).toBe(true);
        expect(read('sub/2026-12-27.log')).toBe('c\n');
    });

    it('밖에서 지운 파일은 새로 만든다', () => {
        const file = daily();
        file.write('a\n');
        file.flush();
        fs.unlinkSync(path.join(dir, '2026-12-27.log'));
        file.write('b\n');
        file.flush();
        expect(read('2026-12-27.log')).toBe('b\n');
    });
});

describe('나누기와 압축', () => {
    it('날짜가 바뀌면 새 파일에 쓰고 이전 파일을 압축한다', async () => {
        const file = daily();
        file.write('a\n');
        file.flush();
        now = new Date(2026, 11, 28, 0, 0, 1);
        file.write('b\n');
        file.flush();
        await until(() => list().join() === '2026-12-27.log.gz,2026-12-28.log');
        expect(gunzip('2026-12-27.log.gz')).toBe('a\n');
        expect(read('2026-12-28.log')).toBe('b\n');
        expect(errors).toEqual([]);
    });

    it('크기를 넘으면 번호를 붙인 파일로 넘어간다', async () => {
        const file = daily({ maxSize: 5 });
        for (const line of ['111111\n', '222222\n', '333333\n']) {
            file.write(line);
            file.flush();
        }
        await until(
            () => list().join() === '2026-12-27.log.1.gz,2026-12-27.log.2,2026-12-27.log.gz',
        );
        expect(gunzip('2026-12-27.log.gz')).toBe('111111\n');
        expect(gunzip('2026-12-27.log.1.gz')).toBe('222222\n');
        expect(read('2026-12-27.log.2')).toBe('333333\n');
    });

    it('다시 시작하면 그날의 마지막 파일에 잇는다 (번호는 숫자로 비교)', () => {
        put('2026-12-27.log.gz');
        put('2026-12-27.log.9.gz');
        put('2026-12-27.log.10', 'x\n');
        const file = daily({ maxSize: 5 });
        file.write('a\n');
        file.flush();
        expect(read('2026-12-27.log.10')).toBe('x\na\n');
    });

    it('마지막 파일이 압축됐거나 가득 찼으면 다음 번호를 쓴다', () => {
        put('2026-12-27.log.gz');
        put('error-2026-12-27.log', 'xxxxxxxx');
        const file = daily({ maxSize: 5 });
        const error = daily({ maxSize: 5, filename: 'error-%DATE%.log' });
        file.write('a\n');
        file.flush();
        error.write('e\n');
        error.flush();
        expect(read('2026-12-27.log.1')).toBe('a\n');
        expect(read('error-2026-12-27.log.1')).toBe('e\n');
    });

    it('두 프로세스가 같은 파일에 써도 줄을 잃지 않는다', async () => {
        const first = daily({ maxSize: 200 });
        const second = daily({ maxSize: 200 });
        for (let i = 0; i < 60; i++) {
            const file = i % 2 ? first : second;
            file.write(`line-${i}\n`);
            file.flush();
            if (i % 7 === 0) await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await until(() => list().filter((name) => !name.endsWith('.gz')).length === 1);
        const all = list().map((name) => (name.endsWith('.gz') ? gunzip(name) : read(name)));
        const lines = all.join('').trim().split('\n').sort();
        expect(lines).toEqual(Array.from({ length: 60 }, (_, i) => `line-${i}`).sort());
        expect(errors).toEqual([]);
    });
});

describe('다른 프로세스와 겹칠 때', () => {
    it('고른 파일이 그 사이 압축됐으면 다음 번호를 쓰고, 압축본을 덮어쓰지 않는다', async () => {
        const file = daily({ maxSize: 5 });
        const realOpen = fs.openSync;
        const target = path.join(dir, '2026-12-27.log');
        // 이름을 고른 뒤 여는 사이에 다른 프로세스가 압축을 마친 상황.
        const spy = jest.spyOn(jest.requireActual('fs'), 'openSync').mockImplementationOnce(((
            ...args: Parameters<typeof fs.openSync>
        ) => {
            fs.writeFileSync(`${target}.gz`, zlib.gzipSync('other\n'));
            return realOpen(...args);
        }) as never);
        file.write('aaaaaaa\n');
        spy.mockRestore();
        file.write('b\n');
        file.flush();
        await until(() => list().includes('2026-12-27.log.1.gz'));
        expect(gunzip('2026-12-27.log.gz')).toBe('other\n');
        expect(gunzip('2026-12-27.log.1.gz')).toBe('aaaaaaa\n');
        expect(list()).not.toContain('2026-12-27.log');
    });
});

describe('폴더', () => {
    it('이미 있는 폴더는 만들지 않는다 (Windows 는 드라이브 루트를 만들 수 없다)', () => {
        expect(() => ensureDirectory(path.parse(process.cwd()).root)).not.toThrow();
        ensureDirectory(path.join(dir, 'a', 'b'));
        expect(fs.statSync(path.join(dir, 'a', 'b')).isDirectory()).toBe(true);
    });
});

describe('오래된 파일 삭제', () => {
    it('파일을 열 때 onOpen 을 부르고, removeExpired 는 쓰지 않은 파일의 것도 지운다', () => {
        put('error-2026-12-01.log');
        const error = daily({ filename: 'error-%DATE%.log', retention: { days: 2 } });
        const file = daily({ onOpen: () => error.removeExpired() });
        file.write('a\n');
        expect(list()).toEqual(['2026-12-27.log']);
    });

    it('일수를 넘긴 자기 파일만 지운다', () => {
        for (const name of [
            '2026-12-24.log.gz',
            '2026-12-24.log.1',
            '2026-12-25.log.gz',
            'error-2026-12-01.log',
            '2026-12-01.log.bak',
            'exceptions.log',
        ]) {
            put(name);
        }
        const file = daily({ retention: { days: 2 } });
        file.write('a\n');
        file.flush();
        expect(list()).toEqual([
            '2026-12-01.log.bak',
            '2026-12-25.log.gz',
            '2026-12-27.log',
            'error-2026-12-01.log',
            'exceptions.log',
        ]);
    });

    it('개수를 넘긴 오래된 파일을 지운다', () => {
        for (const name of ['2026-12-25.log', '2026-12-26.log.gz', '2026-12-26.log.2.gz'])
            put(name);
        put('2026-12-26.log.10.gz');
        const file = daily({ retention: { files: 3 } });
        file.write('a\n');
        file.flush();
        expect(list()).toEqual(['2026-12-26.log.10.gz', '2026-12-26.log.2.gz', '2026-12-27.log']);
    });
});

describe('설정 값', () => {
    it.each([
        ['20m', 20 * 1024 * 1024],
        ['1K', 1024],
        ['0.5g', 512 * 1024 * 1024],
        ['1000', 1000],
        ['0', Infinity],
        ['big', null],
        ['', null],
    ])('크기 %j', (raw, expected) => {
        expect(parseLogSize(raw)).toBe(expected);
    });

    it.each([
        ['30d', { days: 30 }],
        ['14', { files: 14 }],
        ['0', {}],
        ['0d', {}],
        ['soon', null],
    ])('보관 %j', (raw, expected) => {
        expect(parseLogRetention(raw)).toEqual(expected);
    });
});
