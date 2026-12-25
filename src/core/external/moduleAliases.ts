/**
 * module-alias 등록 — 프로젝트 루트를 호출자가 명시한다.
 *
 * `import 'module-alias/register'` 는 `process.cwd()` 에서 위로 올라가며 처음 만나는 package.json 의
 * `_moduleAliases` 를 읽는다. 워크스페이스/모노레포에서 node_modules 가 호이스팅되거나 cwd 가 루트가
 * 아니면 엉뚱한 package.json 을 읽어 별칭이 풀리지 않는다. 여기서는 `base` 를 명시해 cwd 와 무관하게
 * 같은 별칭이 풀리도록 한다(`base` 의 package.json 만 읽는다).
 *
 * 별칭 등록 전에 로드되므로 이 파일은 `@...` 별칭 import 를 쓰면 안 된다(상대 경로/Node 내장만).
 * 진입점은 자기 위치에서 루트를 계산해 넘긴다.
 */

import * as fs from 'fs';
import * as path from 'path';

let registered = false;

/**
 * 코어 폴더의 위치로 프로젝트 루트를 정한다. `src/core` 라면 두 단계 위다. npm 패키지로 설치된 코어는
 * 자기 `package.json` 을 갖고 있고 그 위치로는 프로젝트를 알 수 없으므로 cwd 를 쓴다.
 */
export function resolveProjectRoot(coreDir: string): string {
    const isPackage = fs.existsSync(path.join(coreDir, 'package.json'));
    return isPackage ? process.cwd() : path.resolve(coreDir, '../..');
}

/**
 * `projectRoot/package.json` 의 `_moduleAliases` 를 등록한다.
 * 번들에서는 webpack 이 별칭을 이미 풀었으므로 아무 일도 하지 않는다(`module-alias` 는 번들 안에서 동작하지
 * 않고, pnpm 처럼 그 패키지가 최상위에 없으면 번들에 들어간다).
 * 프로세스당 한 번만 동작한다(첫 호출의 루트가 이긴다) — 진입점이 이미 등록했다면 배럴 등 후속 호출은 무시된다.
 */
export function registerModuleAliases(projectRoot: string): void {
    if (registered || process.env.WEBPACK_BUILD === 'true') return;
    registered = true;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('module-alias')({ base: projectRoot });
}
