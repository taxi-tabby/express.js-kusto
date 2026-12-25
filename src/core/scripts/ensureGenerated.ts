import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { resolveProjectRoot } from '../external/moduleAliases';

/**
 * `.kusto/generated/` 를 지금 소스에 맞춘다. `src/index.ts` 가 그 파일보다 먼저 import 한다.
 *
 * 있어도 다시 만든다: 이 폴더는 커밋하지 않으므로, 새 모듈을 내려받은 뒤 그대로 두면 예전 목록으로
 * 뜬다. 쓰기가 막힌 컨테이너에서는 이미지에 넣어 둔 파일을 그대로 쓴다.
 * 번들에는 이미 들어 있으므로 아무 일도 하지 않는다. 별칭 import 를 쓰지 않는다.
 */
if (process.env.WEBPACK_BUILD !== 'true') {
    const projectRoot = resolveProjectRoot(path.resolve(__dirname, '..'));
    const { status, stderr } = spawnSync(process.execPath, [path.join(__dirname, 'generate.js')], {
        cwd: projectRoot,
        encoding: 'utf8',
    });
    if (status !== 0) {
        if (!fs.existsSync(path.join(projectRoot, '.kusto/generated/index.ts'))) {
            throw new Error(`Type generation failed.\n${stderr}`);
        }
        console.warn(`[kusto] Type generation failed, using the existing files.\n${stderr}`);
    }
}
