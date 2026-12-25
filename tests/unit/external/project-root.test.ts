import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findDependentProject, isInstalledPackage, resolveProjectRoot } from '@ext/projectRoot';

describe('projectRoot', () => {
    let root: string;
    const write = (file: string, content: object): void => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, JSON.stringify(content));
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-root-'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('src/core 는 두 단계 위, 설치된 패키지는 cwd 가 프로젝트다', () => {
        const source = path.join(root, 'src/core');
        expect(isInstalledPackage(source)).toBe(false);
        expect(resolveProjectRoot(source)).toBe(root);

        write('node_modules/core/package.json', { name: 'core' });
        const installed = path.join(root, 'node_modules/core');
        expect(isInstalledPackage(installed)).toBe(true);
        expect(resolveProjectRoot(installed)).toBe(process.cwd());
    });

    it.each(['dependencies', 'devDependencies'])(
        '%s 에 패키지를 적은 프로젝트를 찾고, 그 사이의 다른 package.json 은 지나친다',
        (field) => {
            write('package.json', { workspaces: ['apps/*'] });
            write('apps/api/package.json', { [field]: { core: '^1.0.0' } });
            write('apps/api/src/app/db/default/client/package.json', { name: 'prisma-client' });
            const client = path.join(root, 'apps/api/src/app/db/default/client');
            expect(findDependentProject('core', client)).toBe(path.join(root, 'apps/api'));
        },
    );

    it('BOM 이 붙은 package.json 도 읽는다', () => {
        const text = JSON.stringify({ dependencies: { core: '1.0.0' } });
        fs.writeFileSync(path.join(root, 'package.json'), `\uFEFF${text}`);
        expect(findDependentProject('core', root)).toBe(root);
    });

    it('없으면 undefined', () => {
        write('package.json', { dependencies: { other: '1.0.0' } });
        expect(findDependentProject('core', root)).toBeUndefined();
    });
});
