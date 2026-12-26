import * as fs from 'fs';
import Module from 'module';
import * as path from 'path';

/**
 * 경로 별칭 등록 — 프로젝트 루트를 호출자가 명시한다.
 *
 * cwd 나 이 파일의 위치에서 프로젝트를 짐작하지 않는다. 워크스페이스/모노레포에서 node_modules 가 호이스팅되거나
 * cwd 가 루트가 아니면 엉뚱한 package.json 을 읽어 별칭이 풀리지 않는다.
 *
 * 별칭 등록 전에 로드되므로 이 파일은 `@...` 별칭 import 를 쓰면 안 된다(상대 경로/Node 내장만).
 * 진입점은 자기 위치에서 루트를 계산해 넘긴다.
 */

type ResolveFilename = (this: unknown, request: string, ...rest: unknown[]) => string;

let registered = false;

/**
 * `projectRoot/package.json` 의 `_moduleAliases` 를 등록한다. `require('별칭')` 과 `require('별칭/경로')` 가 풀린다.
 * 번들에서는 webpack 이 별칭을 이미 풀었으므로 아무 일도 하지 않는다.
 * 프로세스당 한 번만 동작한다(첫 호출의 루트가 이긴다) — 진입점이 이미 등록했다면 배럴 등 후속 호출은 무시된다.
 */
export function registerModuleAliases(projectRoot: string): void {
    if (registered || process.env.WEBPACK_BUILD === 'true') return;
    registered = true;

    const text = fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8');
    const { _moduleAliases = {} } = JSON.parse(text.replace(/^\uFEFF/, '')) as {
        _moduleAliases?: Record<string, string>;
    };
    // `@lib` 과 `@` 처럼 겹치면 긴 것이 이긴다.
    const aliases = Object.entries(_moduleAliases)
        .map(([alias, target]) => [alias, path.resolve(projectRoot, target)] as const)
        .sort(([a], [b]) => b.length - a.length);

    // Node 20 에서 `require` 의 경로 해석에 끼어드는 방법은 이것뿐이다(`module.registerHooks` 는 22.15 부터).
    const internals = Module as unknown as { _resolveFilename: ResolveFilename };
    const original = internals._resolveFilename;
    internals._resolveFilename = function (request, ...rest) {
        const match = aliases.find(
            ([alias]) => request === alias || request.startsWith(`${alias}/`),
        );
        const resolved = match ? path.join(match[1], request.slice(match[0].length)) : request;
        return original.call(this, resolved, ...rest);
    };
}
