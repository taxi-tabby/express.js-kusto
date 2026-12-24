import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-update-'));
jest.mock('@core/updater/paths', () => {
    const p = jest.requireActual<typeof import('path')>('path');
    const updater = p.join(mockRoot, 'src/core/updater');
    return {
        PROJECT_ROOT: mockRoot,
        UPDATER_DIR: updater,
        MAP_DIR: p.join(updater, 'map'),
        PACKAGES_DIR: p.join(updater, 'packages'),
        PACKAGE_JSON_PATH: p.join(mockRoot, 'package.json'),
        BACKUPS_DIR: p.join(mockRoot, '.kusto/update-backups'),
    };
});
// 별칭은 jest 가 해석한다. 임시 루트에는 package.json 이 없어 등록할 수 없다.
jest.mock('@ext/moduleAliases', () => ({ registerModuleAliases: () => undefined }));

import archiver = require('archiver');
import { performUpdate } from '@core/updater/update';
import { hashBuffer, FileMap } from '@core/updater/checksum';

const packagePath = path.join(mockRoot, 'package.zip');
const backupsDir = path.join(mockRoot, '.kusto/update-backups');

function write(files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
        const target = path.join(mockRoot, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
}
const read = (rel: string): string => fs.readFileSync(path.join(mockRoot, rel), 'utf8');
const exists = (rel: string): boolean => fs.existsSync(path.join(mockRoot, rel));
const mapOf = (files: Record<string, string>): FileMap =>
    Object.fromEntries(
        Object.entries(files).map(([rel, content]) => [
            rel,
            { checksum: hashBuffer(Buffer.from(content)), algo: 'sha256' as const },
        ]),
    );
const installed = (files: Record<string, string>): void =>
    write({ 'src/core/updater/.installed-map.json': JSON.stringify(mapOf(files)) });

async function buildPackage(
    files: Record<string, string>,
    extra: Record<string, string> = {},
): Promise<void> {
    const archive = archiver('zip');
    const output = fs.createWriteStream(packagePath);
    const closed = new Promise<void>((resolve) => output.on('close', () => resolve()));
    archive.pipe(output);
    archive.append(JSON.stringify(mapOf(files)), { name: 'file-map/map.json' });
    archive.append('', { name: 'files/', type: 'directory' } as archiver.EntryData);
    for (const [rel, content] of Object.entries(files)) {
        archive.append(content, { name: `files/${rel}` });
    }
    for (const [name, content] of Object.entries(extra)) archive.append(content, { name });
    await archive.finalize();
    await closed;
}

describe('kusto update apply', () => {
    let output: string;

    beforeEach(() => {
        fs.rmSync(mockRoot, { recursive: true, force: true });
        write({ 'package.json': '{"version":"0.2.10","dependencies":{"express":"^4.18.3"}}' });
        output = '';
        for (const method of ['log', 'warn', 'error'] as const) {
            jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
                output += args.join(' ') + '\n';
            });
        }
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(() => fs.rmSync(mockRoot, { recursive: true, force: true }));

    it('패키지가 담고 있어도 사용자 소유 파일은 덮어쓰지 않는다', async () => {
        const consumer = {
            '.env': 'mine',
            Dockerfile: 'mine',
            'src/app/routes/route.ts': 'mine',
            'src/core/updater/compare.ts': 'mine',
        };
        write(consumer);
        await buildPackage({
            ...Object.fromEntries(Object.keys(consumer).map((rel) => [rel, 'theirs'])),
            'src/core/a.ts': 'new',
        });

        await performUpdate({ packagePath, yes: true });

        expect(read('src/core/a.ts')).toBe('new');
        for (const rel of Object.keys(consumer)) expect(read(rel)).toBe('mine');
    });

    it('설치 맵에 남은 사용자 파일은 새 패키지에 없어도 지우지 않는다', async () => {
        const old = {
            'tests/a.test.ts': 'mine',
            'public/robots.txt': 'mine',
            'src/core/old.ts': 'x',
        };
        write(old);
        installed(old);
        await buildPackage({ 'src/core/a.ts': 'new' });

        await performUpdate({ packagePath, yes: true });

        expect(exists('tests/a.test.ts')).toBe(true);
        expect(exists('public/robots.txt')).toBe(true);
        expect(exists('src/core/old.ts')).toBe(false);
    });

    it('빈 파일 맵은 거부하고 설치된 파일을 남긴다', async () => {
        write({ 'src/core/a.ts': 'x' });
        installed({ 'src/core/a.ts': 'x' });
        await buildPackage({});

        await expect(performUpdate({ packagePath, yes: true })).rejects.toThrow(
            'lists no framework files',
        );
        expect(read('src/core/a.ts')).toBe('x');
    });

    it('사용자가 고친 프레임워크 파일을 알리고, 성공해도 그 백업을 남긴다', async () => {
        write({ 'src/core/a.ts': 'edited', 'src/core/b.ts': 'old' });
        installed({ 'src/core/a.ts': 'old', 'src/core/b.ts': 'old' });
        await buildPackage({ 'src/core/a.ts': 'new', 'src/core/b.ts': 'new' });

        await performUpdate({ packagePath, yes: true });

        expect(output).toMatch(/will be OVERWRITTEN:\s+- src\/core\/a\.ts\s+Your versions/);
        const [run] = fs.readdirSync(backupsDir);
        expect(read(`.kusto/update-backups/${run}/src/core/a.ts`)).toBe('edited');
    });

    it('설치 기록이 없으면 무엇을 고쳤는지 알 수 없으므로, 덮어쓰는 파일을 모두 알리고 백업을 남긴다', async () => {
        write({ 'src/index.ts': 'customised' });
        await buildPackage({ 'src/index.ts': 'new' });

        await performUpdate({ packagePath, yes: true });

        expect(output).toMatch(/will be OVERWRITTEN:\s+- src\/index\.ts/);
        const [run] = fs.readdirSync(backupsDir);
        expect(read(`.kusto/update-backups/${run}/src/index.ts`)).toBe('customised');
    });

    it('고친 파일이 없으면 성공 후 백업을 지운다', async () => {
        write({ 'src/core/a.ts': 'old' });
        installed({ 'src/core/a.ts': 'old' });
        await buildPackage({ 'src/core/a.ts': 'new' });

        await performUpdate({ packagePath, yes: true });

        expect(fs.readdirSync(backupsDir)).toEqual([]);
    });

    it('남겨 둔 백업은 다음 실행(--dry-run, 실패)이 지우지 않는다', async () => {
        write({ 'src/core/a.ts': 'old' });
        await buildPackage({ 'src/core/a.ts': 'new' });
        await performUpdate({ packagePath, yes: true, keepBackup: true });
        const kept = fs.readdirSync(backupsDir);
        expect(kept).toHaveLength(1);

        await performUpdate({ packagePath, dryRun: true });
        await expect(performUpdate({ packagePath: 'typo.zip' })).rejects.toThrow('not found');

        expect(fs.readdirSync(backupsDir)).toEqual(kept);
        expect(read(`.kusto/update-backups/${kept[0]}/src/core/a.ts`)).toBe('old');
    });

    it('새 버전이 요구하는 의존성 차이를 알린다', async () => {
        await buildPackage(
            { 'src/core/a.ts': 'new' },
            {
                'framework-dependencies.json':
                    '{"dependencies":{"express":"^5.3.0"},"devDependencies":{"webpack":"^5.0.0"}}',
            },
        );

        await performUpdate({ packagePath, dryRun: true });

        expect(output).toContain('express: ^4.18.3 -> ^5.3.0');
        expect(output).toContain('webpack: (not installed) -> ^5.0.0');
    });

    it('확인 질문에 답 없이 입력이 끝나면 실패하고 아무것도 쓰지 않는다', async () => {
        await buildPackage({ 'src/core/a.ts': 'new' });
        const stdin = new PassThrough();
        stdin.end();
        const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
        Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
        try {
            await expect(performUpdate({ packagePath })).rejects.toThrow('end of input');
        } finally {
            Object.defineProperty(process, 'stdin', original);
        }
        expect(exists('src/core/a.ts')).toBe(false);
    });
});
