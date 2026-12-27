import { LogBatch, type LogBatchOptions, type LogEntry } from '@ext/logBatch';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const entry = (line: string): LogEntry => ({ time: 1, level: 'Info', line });

function setup(options: Partial<LogBatchOptions> = {}) {
    const sent: string[][] = [];
    const problems: string[] = [];
    const batch = new LogBatch(
        {
            name: 'remote',
            intervalMs: 20,
            retryMs: 5,
            send: async (entries) => {
                sent.push(entries.map(({ line }) => line));
            },
            ...options,
        },
        (text) => problems.push(text),
    );
    const push = (...lines: string[]) => lines.forEach((line) => batch.push(entry(line)));
    return { batch, sent, problems, push };
}

describe('LogBatch', () => {
    it('간격 동안 모아 한 번에 보낸다', async () => {
        const { sent, push } = setup();
        push('a', 'b');
        expect(sent).toEqual([]);
        await wait(60);
        expect(sent).toEqual([['a', 'b']]);
    });

    it('건수와 바이트 한도로 나누고, 가득 차면 간격을 기다리지 않는다', async () => {
        const { sent, push } = setup({ intervalMs: 60_000, maxEntries: 2 });
        push('a', 'b', 'c');
        await wait(10);
        expect(sent).toEqual([['a', 'b']]);

        // '가' 는 UTF-8 로 3바이트, 한 건마다 2바이트가 더 든다.
        const bytes = setup({ maxBytes: 10, entryOverheadBytes: 2 });
        bytes.push('가', '나', '다');
        await bytes.batch.drain(1000);
        expect(bytes.sent).toEqual([['가', '나'], ['다']]);
    });

    it('한 건의 한도를 넘는 줄은 글자를 깨지 않고 자른다', async () => {
        const { batch, sent, push } = setup({ maxEntryBytes: 64 });
        push('가'.repeat(100));
        await batch.drain(1000);
        const line = sent[0]![0]!;
        expect(Buffer.byteLength(line)).toBeLessThanOrEqual(64);
        expect(line).toMatch(/^가+\.\.\.\[truncated\]$/);
    });

    it('실패하면 순서를 지켜 다시 보내고, 실패와 복구를 한 번씩 알린다', async () => {
        const sent: string[] = [];
        let failures = 3;
        const { batch, problems, push } = setup({
            send: async (entries) => {
                if (failures-- > 0) throw new Error('offline');
                sent.push(...entries.map(({ line }) => line));
            },
        });
        push('a');
        await wait(25);
        push('b');
        expect(await batch.drain(2000)).toBe(true);
        expect(sent).toEqual(['a', 'b']);
        expect(problems).toEqual([
            expect.stringMatching(/remote.*offline/),
            expect.stringMatching(/remote.*again/),
        ]);
    });

    it('retryable: false 인 오류는 그 묶음만 버린다', async () => {
        const sent: string[] = [];
        const { batch, problems, push } = setup({
            maxEntries: 1,
            send: async ([first]) => {
                if (first!.line === 'bad') {
                    throw Object.assign(new Error('refused'), { retryable: false });
                }
                sent.push(first!.line);
            },
        });
        push('bad', 'good');
        expect(await batch.drain(1000)).toBe(false);
        expect(sent).toEqual(['good']);
        expect(problems).toEqual([expect.stringMatching(/1 .*dropped.*refused/)]);
    });

    it('동기로 던지는 send 도 실패로 다룬다', async () => {
        const { batch, problems, push } = setup({
            send: () => {
                throw Object.assign(new Error('sync'), { retryable: false });
            },
        });
        push('a');
        await batch.drain(1000);
        expect(problems).toHaveLength(1);
    });

    it('응답하지 않는 전송은 중단하고 다시 보낸다', async () => {
        let calls = 0;
        const aborted: boolean[] = [];
        const { batch, push } = setup({
            sendTimeoutMs: 20,
            send: (_entries, signal) => {
                if (++calls > 1) return Promise.resolve();
                signal.addEventListener('abort', () => aborted.push(true));
                return new Promise(() => undefined);
            },
        });
        push('a');
        expect(await batch.drain(2000)).toBe(true);
        expect(calls).toBe(2);
        expect(aborted).toEqual([true]);
    });

    it('대기열이 가득 차면 오래된 줄부터 버리고 알린다', async () => {
        const sent: string[] = [];
        let online = false;
        const { batch, problems, push } = setup({
            maxQueuedBytes: 3,
            send: async (entries) => {
                if (!online) throw new Error('offline');
                sent.push(...entries.map(({ line }) => line));
            },
        });
        push('a', 'b', 'c', 'd', 'e');
        online = true;
        await batch.drain(1000);
        expect(sent).toEqual(['c', 'd', 'e']);
        expect(problems.join()).toMatch(/dropped/);
    });

    it('drain 은 시간을 넘기면 false 로 끝난다', async () => {
        const { batch, push } = setup({ send: () => Promise.reject(new Error('offline')) });
        push('a');
        const started = Date.now();
        expect(await batch.drain(50)).toBe(false);
        expect(Date.now() - started).toBeLessThan(1000);
        batch.close();
    });

    it('보내는 중에 닫아도 남은 줄을 돌려준다', async () => {
        const { batch, push } = setup({ maxEntries: 1, send: () => new Promise(() => undefined) });
        push('a', 'b');
        expect(batch.close().map(({ line }) => line)).toEqual(['a', 'b']);
    });

    it('send 를 원래 객체의 메서드로 부른다', async () => {
        class Remote {
            readonly name = 'remote';
            readonly sent: string[] = [];
            async send(entries: readonly LogEntry[]) {
                this.sent.push(...entries.map(({ line }) => line));
            }
        }
        const remote = new Remote();
        const batch = new LogBatch(remote, () => undefined);
        batch.push(entry('a'));
        await batch.drain(1000);
        expect(remote.sent).toEqual(['a']);
    });

    it('오래 실패한 뒤에도 drain 하는 동안에는 자주 다시 보낸다', async () => {
        let online = false;
        const { batch, push } = setup({
            retryMs: 20_000,
            send: async () => {
                if (!online) throw new Error('offline');
            },
        });
        push('a');
        setTimeout(() => (online = true), 100);
        expect(await batch.drain(3000)).toBe(true);
    });

    it.each([
        ['send', undefined],
        ['sendTimeoutMs', 0],
        ['retryMs', 0],
        ['intervalMs', -1],
        ['maxEntries', 0],
        ['maxEntryBytes', 5],
        ['maxBytes', Number.NaN],
        ['sendTimeoutMs', 3e9],
    ])('잘못된 옵션은 거부한다: %s = %s', (key, value) => {
        expect(() => setup({ [key]: value })).toThrow(new RegExp(key));
    });

    it('drain(Infinity) 는 다 보낼 때까지 기다린다', async () => {
        const { batch, push } = setup({ send: () => new Promise((r) => setTimeout(r, 50)) });
        push('a');
        expect(await batch.drain(Infinity)).toBe(true);
    });

    it('대기열이 가득 찬 채로도 로그 호출이 느려지지 않는다', () => {
        const { batch } = setup({
            maxQueuedBytes: 100_000,
            send: () => Promise.reject(new Error()),
        });
        const splice = jest.spyOn(Array.prototype, 'splice');
        for (let i = 0; i < 200_000; i++) batch.push(entry('x'));
        const calls = splice.mock.calls.length;
        splice.mockRestore();
        batch.close();
        expect(calls).toBeLessThan(1000);
    });
});
