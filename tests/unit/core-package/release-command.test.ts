import { Command } from 'commander';

const { nextVersion, releaseCommand, select } = require('../../../packages/release/command');

const run = (...args: string[]) => {
    const release = releaseCommand(Command);
    return release.parseAsync(args, { from: 'user' });
};

describe('kusto release', () => {
    it.each([
        ['0.3.9', 'patch', '0.3.10'],
        ['0.3.9', 'minor', '0.4.0'],
        ['0.3.9', 'major', '1.0.0'],
        ['0.3.9', '0.10.0', '0.10.0'],
    ])('%s 에서 %s 는 %s', (current, bump, expected) => {
        expect(nextVersion(current, bump)).toBe(expected);
    });

    it.each(['0.3.9', '0.3.8', '0.2.10', '0.4.0-beta.0', 'latest', 'v0.4.0', '--help', 'toString'])(
        '0.3.9 에서 %s 로는 올리지 않는다',
        (bump) => {
            expect(() => nextVersion('0.3.9', bump)).toThrow();
        },
    );

    it('고른 산출물을 만드는 순서로 돌려주고, 모르는 이름은 거부한다', () => {
        expect(select(['template', 'package'], ['package', 'template'])).toEqual([
            'package',
            'template',
        ]);
        expect(select([], ['package', 'template'])).toEqual(['package', 'template']);
        expect(() => select(['pakage'], ['package'])).toThrow('Unknown: pakage');
    });

    it('zip 은 더 만들지 않는다', async () => {
        await expect(run('build', 'zip')).rejects.toThrow('Unknown: zip');
    });

    it('확인 없이는 배포를 시작하지 않는다', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const isTTY = process.stdin.isTTY;
        process.stdin.isTTY = false;
        try {
            await expect(run('publish', '0.4.0-beta.0')).rejects.toThrow('Not published');
            await expect(run('publish', '0.4.0 --ref x', '--yes')).rejects.toThrow('Invalid');
        } finally {
            process.stdin.isTTY = isTTY;
            log.mockRestore();
        }
    });
});
