import { LeveledLogger, type LogOutputOptions, type LogSink } from '@ext/leveledLogger';

const LEVELS = { Error: 0, Warn: 1, Info: 2, Debug: 3 } as const;

function setup(outputs: string[] | null, sinks: string[] = []) {
    const lines: string[] = [];
    const problems: string[] = [];
    const memory = (name: string): LogSink => ({
        name,
        level: 'Debug',
        silent: false,
        write: (line) => {
            lines.push(line);
            return true;
        },
    });
    const log = LeveledLogger.create({
        levels: LEVELS,
        level: 'Debug',
        sinks: sinks.map(memory),
        format: (record) => String(record.message),
        outputs: {
            selected: outputs,
            level: 'Info',
            format: (record) => JSON.stringify({ message: record.message }),
            fallback: memory('console'),
            report: (text) => problems.push(text),
        },
    });
    const sent: string[] = [];
    const send = async (entries: readonly { line: string }[]) => {
        sent.push(...entries.map(({ line }) => JSON.parse(line).message));
    };
    return { log, lines, problems, sent, send };
}

describe('addOutput', () => {
    it('LOG_OUTPUTS 를 정하지 않았으면 더한 출력을 모두 쓴다', async () => {
        const { log, lines, sent, send } = setup(null, ['console']);
        expect(log.addOutput({ name: 'remote', send })).toBe(true);
        log.Info('a');
        log.Debug('detail');
        expect(await log.drain()).toBe(true);
        expect(sent).toEqual(['a']);
        expect(lines).toEqual(['a', 'detail']);
    });

    it('고르지 않은 출력은 쓰지 않는다', async () => {
        const { log, sent, send } = setup(['console'], ['console']);
        expect(log.addOutput({ name: 'remote', send })).toBe(false);
        log.Info('a');
        await log.drain();
        expect(sent).toEqual([]);
    });

    it('더하기 전의 로그를 시각과 함께 이어서 보낸다', async () => {
        const { log, lines } = setup(['remote']);
        const times: number[] = [];
        const before = Date.now();
        log.Info('boot');
        log.Warn('careful');
        await new Promise((resolve) => setTimeout(resolve, 20));
        const added = Date.now();
        const levels: string[] = [];
        log.addOutput({
            name: 'remote',
            level: 'Warn',
            send: async (entries) => {
                times.push(...entries.map(({ time }) => time));
                levels.push(...entries.map(({ level }) => level));
            },
        });
        log.outputsReady();
        await log.drain();
        expect(levels).toEqual(['Warn']);
        expect(times[0]).toBeGreaterThanOrEqual(before);
        expect(times[0]).toBeLessThan(added);
        expect(lines).toEqual([]);
    });

    it('고른 출력을 아무도 더하지 않으면 알리고, 다른 출력이 없으면 콘솔에 쓴다', () => {
        const only = setup(['remot']);
        only.log.Info('boot');
        only.log.outputsReady();
        only.log.Info('later');
        expect(only.problems).toEqual([expect.stringContaining("'remot'")]);
        expect(only.lines).toEqual(['boot', 'later']);

        const both = setup(['console', 'remot'], ['console']);
        both.log.Info('boot');
        both.log.outputsReady();
        both.log.outputsReady();
        expect(both.problems).toHaveLength(1);
        expect(both.lines).toEqual(['boot']);
    });

    it('기다리는 로그가 너무 많아지면 더 모으지 않고 콘솔에 쓴다', () => {
        const { log, lines } = setup(['remote']);
        for (let i = 0; i < 10_001; i++) log.Info(i);
        expect(lines).toHaveLength(10_001);
        expect(lines[0]).toBe('0');
    });

    it('같은 이름, 모르는 레벨은 거부한다', () => {
        const { log, send } = setup(null, ['console']);
        expect(() => log.addOutput({ name: 'console', send })).toThrow(/console/);
        expect(() => log.addOutput({ name: 'x', level: 'Loud' as 'Info', send })).toThrow(/Loud/);
    });

    it('end 는 보내지 않은 로그를 보내고 끝난다', async () => {
        const { log, sent, send } = setup(null);
        log.addOutput({ name: 'remote', send });
        log.Info('last');
        await new Promise<void>((resolve) => log.end(resolve));
        expect(sent).toEqual(['last']);
    });

    it('LOG_OUTPUTS 를 정하지 않아도 더하기 전의 로그를 보낸다', async () => {
        const { log, lines, problems, sent, send } = setup(null, ['console']);
        log.Info('boot');
        log.addOutput({ name: 'remote', send });
        log.outputsReady();
        await log.drain();
        expect(sent).toEqual(['boot']);
        expect(lines).toEqual(['boot']);
        expect(problems).toEqual([]);
        expect(log.transports.map((output) => (output as LogSink).name)).toEqual([
            'console',
            'remote',
        ]);
    });

    it('레벨 이름을 문자열로 둔 옵션도 받는다', () => {
        const { log, send } = setup(null);
        const options: LogOutputOptions = { name: 'remote', level: 'Warn', send };
        expect(log.addOutput(options)).toBe(true);
    });

    it('고른 출력인지 알려 준다', () => {
        expect(setup(null).log.isOutputSelected('remote')).toBe(true);
        expect(setup(['remote']).log.isOutputSelected('Remote')).toBe(true);
        expect(setup(['console']).log.isOutputSelected('remote')).toBe(false);
    });

    it.each(['close', 'remove'] as const)('%s 는 보내지 못한 로그를 버리지 않는다', (method) => {
        const { log, send } = setup(['remote']);
        const stderr: string[] = [];
        const spy = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation((text) => stderr.push(String(text)) > 0);
        log.addOutput({ name: 'remote', send });
        log.Info('queued');
        if (method === 'close') log.close();
        else log.remove(log.transports[0] as LogSink);
        spy.mockRestore();
        expect(stderr.map((line) => JSON.parse(line).message)).toEqual(['queued']);
        expect(log.transports).toEqual([]);
    });
});
