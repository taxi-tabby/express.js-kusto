import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

/**
 * `overrides` 의 부모는 그 패키지를 직접 요구하는 패키지여야 한다. 멀리 있는 조상(`jest` → `glob`)을 적으면
 * npm 10 과 11 이 서로 다르게 풀어서, 한쪽이 만든 lock 을 다른 쪽의 `npm ci` 가 거부한다.
 */
describe('package.json overrides', () => {
    const { overrides } = read('package.json') as {
        overrides: Record<string, Record<string, string>>;
    };
    const { packages } = read('package-lock.json') as {
        packages: Record<
            string,
            { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> }
        >;
    };
    const pairs = Object.entries(overrides).flatMap(([parent, children]) =>
        Object.keys(children).map((child) => [parent, child] as const),
    );

    it.each(pairs)('%s 는 %s 를 직접 요구한다', (parent, child) => {
        const installed = Object.entries(packages).filter(([key]) =>
            key.endsWith(`node_modules/${parent}`),
        );
        expect(installed.length).toBeGreaterThan(0);
        for (const [, entry] of installed) {
            expect({ ...entry.dependencies, ...entry.peerDependencies }).toHaveProperty([child]);
        }
    });
});
