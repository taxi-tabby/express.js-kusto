import * as fs from 'fs';
import * as path from 'path';

const { PUBLIC_PATHS } = require('../../../packages/core/manifest');

const root = path.resolve(__dirname, '../../..');
const FOLDERS: Record<string, string> = { core: '', lib: 'lib/', ext: 'external/' };

function filesIn(target: string): string[] {
    if (fs.statSync(target).isFile()) return [target];
    return fs
        .readdirSync(target, { withFileTypes: true })
        .filter((entry) => !['client', 'superpowers'].includes(entry.name))
        .flatMap((entry) => filesIn(path.join(target, entry.name)));
}

/** 사용자가 보는 글과 코드에서 import 하는 코어 경로. */
function importedPaths(): Map<string, string> {
    const found = new Map<string, string>();
    for (const target of ['docs', 'README.md', 'packages/core/README.md', 'src/app']) {
        for (const file of filesIn(path.join(root, target))) {
            if (!/\.(md|ts)$/.test(file)) continue;
            const text = fs.readFileSync(file, 'utf8');
            const pattern =
                /(?:from|import|module|import\(|require\()\s*['"]@(core|lib|ext)\/([^'"]+)['"]/g;
            for (const [, alias, name] of text.matchAll(pattern)) {
                found.set(FOLDERS[alias!] + name, path.relative(root, file));
            }
        }
    }
    return found;
}

/** npm 패키지가 계속 지원하기로 한 경로. 안내한 경로가 빠지거나, 파일이 옮겨져 사라지면 안 된다. */
describe('패키지의 공개 경로', () => {
    it('문서와 앱 코드가 import 하는 경로를 모두 포함한다', () => {
        const imported = importedPaths();
        expect(imported.has('lib/http/routing/expressRouter')).toBe(true);
        const missing = [...imported].filter(([name]) => !PUBLIC_PATHS.includes(name));
        expect(missing).toEqual([]);
    });

    it('모두 실제로 있는 파일이다', () => {
        const missing = PUBLIC_PATHS.filter(
            (name: string) => !fs.existsSync(path.join(root, 'src/core', `${name}.ts`)),
        );
        expect(missing).toEqual([]);
    });
});
