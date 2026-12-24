import { isFrameworkOwnedPath, shouldSkipDirectory } from '@core/updater/analy';

/**
 * 회귀 (배포 맵 누설):
 * 자체 업데이터(`kusto update`)는 "프레임워크 소유 파일만" 배포해야 하는데(updater/AGENTS.md),
 * 스캔이 inclusive-by-default 라 소비자 소유 파일이 맵에 새어 들어가 업데이트 때 소비자 파일을
 * 덮어썼다. 엄격 재분석으로 확정한 제외/배포 경계를 두 SSOT 술어로 고정한다:
 *   - shouldSkipDirectory  : 프레임워크 파일이 있을 수 없는 디렉토리 스킵
 *   - isFrameworkOwnedPath : 쓰거나 지워도 되는 경로의 허용 목록(패키지 생성과 적용이 함께 쓴다)
 */
describe('updater 배포 맵 — 소비자 소유 파일 제외', () => {
    describe('shouldSkipDirectory — 소비자 소유 트리 스킵', () => {
        it.each([
            ['node_modules', 'node_modules'],
            ['app', 'src/app'],
            ['routes', 'src/app/routes'],
            ['updater', 'src/core/updater'],
            ['tests', 'tests'],
            ['unit', 'tests/unit'],
            ['public', 'public'],
            ['.superpowers', '.superpowers'],
            ['logs', 'logs'],
        ])('스킵한다: %s (%s)', (dirName, relativePath) => {
            expect(shouldSkipDirectory(dirName, relativePath)).toBe(true);
        });

        it.each([
            ['src', 'src'],
            ['core', 'src/core'],
            ['lib', 'src/core/lib'],
            ['docs', 'docs'],
            ['bin', 'bin'],
        ])('스킵하지 않는다(배포 대상): %s (%s)', (dirName, relativePath) => {
            expect(shouldSkipDirectory(dirName, relativePath)).toBe(false);
        });
    });

    describe('isFrameworkOwnedPath — 소유 경계', () => {
        it.each([
            'jest.config.ts',
            'prisma.config.ts',
            'CLAUDE.md',
            'README.md',
            'package.json',
            'tsconfig.json',
            'Dockerfile',
            '.env',
            '.env.template',
            'eslint.config.js',
            '.prettierrc.json',
            '.editorconfig',
            'tests/a.test.ts',
            'src/app/routes/route.ts',
            'src/core/updater/update.ts',
            'src/core/Updater/update.ts',
            'src/core/../app/routes/route.ts',
            'src/core\\..\\app\\route.ts',
            'src/core/lib/types/generated-db-types.ts',
        ])('사용자 소유(배포 제외): %s', (relativePath) => {
            expect(isFrameworkOwnedPath(relativePath)).toBe(false);
        });

        it.each([
            'src/index.ts',
            'bin/kusto.js',
            'docs/10-extension-system.md',
            'src/core/lib/data/database/prismaManager.ts',
        ])('프레임워크 소유(배포 대상): %s', (relativePath) => {
            expect(isFrameworkOwnedPath(relativePath)).toBe(true);
        });
    });
});
