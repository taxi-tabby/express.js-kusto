import * as fs from 'fs';
import * as path from 'path';

/**
 * 코어 폴더의 위치로 프로젝트 루트를 정한다. `src/core` 라면 두 단계 위다. npm 패키지로 설치된 코어는
 * 자기 `package.json` 을 갖고 있고 그 위치로는 프로젝트를 알 수 없으므로 cwd 를 쓴다.
 */
export function resolveProjectRoot(coreDir: string): string {
    const isPackage = fs.existsSync(path.join(coreDir, 'package.json'));
    return isPackage ? process.cwd() : path.resolve(coreDir, '../..');
}
