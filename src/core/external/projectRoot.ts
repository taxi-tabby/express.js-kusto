import * as fs from 'fs';
import * as path from 'path';

/** 코어 폴더가 npm 패키지로 설치된 것인지. 그때만 폴더 안에 자기 `package.json` 이 있다. */
export function isInstalledPackage(coreDir: string): boolean {
    return fs.existsSync(path.join(coreDir, 'package.json'));
}

/**
 * 코어 폴더의 위치로 프로젝트 루트를 정한다. `src/core` 라면 두 단계 위다. npm 패키지로 설치된 코어는
 * 그 위치로는 프로젝트를 알 수 없으므로 cwd 를 쓴다.
 */
export function resolveProjectRoot(coreDir: string): string {
    return isInstalledPackage(coreDir) ? process.cwd() : path.resolve(coreDir, '../..');
}

/**
 * `from` 에서 위로 올라가며 `packageName` 을 의존성으로 적은 첫 프로젝트를 찾는다. 가장 가까운 `package.json`
 * 을 쓰지 않는 이유: Prisma 가 `src/app/db/<name>/client` 에도 하나 만든다.
 */
export function findDependentProject(packageName: string, from: string): string | undefined {
    for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
        const file = path.join(dir, 'package.json');
        if (fs.existsSync(file)) {
            // Windows 도구가 붙이는 BOM 은 npm 도 받아들인다.
            const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
            const { dependencies, devDependencies } = JSON.parse(text) as {
                dependencies?: Record<string, string>;
                devDependencies?: Record<string, string>;
            };
            if (dependencies?.[packageName] || devDependencies?.[packageName]) return dir;
        }
        if (path.dirname(dir) === dir) return undefined;
    }
}
