import * as fs from 'fs';
import * as path from 'path';

/**
 * 이 저장소의 루트에서 `npm publish` 를 실행하면 저장소 전체가 `kusto-server` 로 올라간다.
 * npm 에 올리는 것은 `packages/core/build.js` 가 따로 만드는 패키지뿐이다.
 */
const root = path.resolve(__dirname, '..', '..', '..');

describe('npm 에 올릴 수 있는 것', () => {
    it('저장소 루트는 올릴 수 없다', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
        expect(pkg.private).toBe(true);
    });

    it('만든 코어 패키지는 올릴 수 있다', () => {
        const { manifest } = require(path.join(root, 'packages/core/build.js'));
        expect(manifest()).toMatchObject({
            name: '@expressjs-kusto/core',
            publishConfig: { access: 'public' },
        });
        expect(manifest()).not.toHaveProperty('private');
    });
});
