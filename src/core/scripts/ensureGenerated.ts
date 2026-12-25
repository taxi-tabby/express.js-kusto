import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * `.kusto/generated/` 가 없으면 만든다. `src/index.ts` 가 그 파일보다 먼저 import 한다.
 *
 * `npm run dev` 와 빌드는 스스로 생성하지만, 새로 받은 저장소나 막 업데이트한 프로젝트에서
 * `npm start` 를 바로 실행하면 파일이 없다. 번들에는 이미 들어 있으므로 아무 일도 하지 않는다.
 * 별칭 등록과 무관하게 동작하도록 Node 내장 모듈만 쓴다.
 */
if (process.env.WEBPACK_BUILD !== 'true') {
    const projectRoot = path.resolve(__dirname, '../../..');
    if (!fs.existsSync(path.join(projectRoot, '.kusto/generated/index.ts'))) {
        const { status } = spawnSync(process.execPath, [path.join(__dirname, 'generate.js')], {
            cwd: projectRoot,
            stdio: 'inherit',
        });
        if (status !== 0) {
            throw new Error('Type generation failed. Run `npm run generate` to see the cause.');
        }
    }
}
