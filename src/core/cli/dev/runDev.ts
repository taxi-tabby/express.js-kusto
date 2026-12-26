import * as path from 'path';
import { createInterface } from 'readline';
import { watchSources } from './sourceWatcher';
import { Supervisor } from './supervisor';

export interface DevOptions {
    /** `src/index.ts` 대신 빌드한 `dist/server.js` 를 실행한다. */
    serve?: boolean;
}

/** 마지막 변경 뒤에 기다리는 시간. 편집기나 git 이 여러 파일을 고쳐도 한 번만 다시 시작한다. */
const DELAY_MS = 1000;

const CORE_DIR = path.resolve(__dirname, '../..');

const report = (message: string): void => console.log(`[kusto dev] ${message}`);

/** 서버를 켜기까지 차례로 실행할 Node 명령. */
function steps(root: string, serve: boolean): string[][] {
    const generate = path.join(CORE_DIR, 'scripts/generate.js');
    if (serve) return [[generate, '--build'], ['dist/server.js']];

    const tsNode = require.resolve('ts-node/dist/bin.js', { paths: [root] });
    // npm 패키지에서는 컴파일된 JS 다.
    const kusto = path.join(CORE_DIR, 'cli/kusto');
    const cli = path.extname(__filename) === '.ts' ? [tsNode, `${kusto}.ts`] : [`${kusto}.js`];
    return [[...cli, 'db', 'generate', '--all'], [generate], [tsNode, 'src/index.ts']];
}

/** `kusto dev`. Ctrl+C 를 받을 때까지 끝나지 않는다. */
export function runDev(root: string, options: DevOptions): void {
    const serve = options.serve ?? false;
    // 이 프로세스에서 `.env` 를 읽으면 안 된다. 읽은 값이 자식에게는 셸의 값으로 보여, 파일을 고쳐도 바뀌지 않는다.
    const supervisor = new Supervisor(steps(root, serve), {
        cwd: root,
        env: { ...process.env, NODE_ENV: 'development' },
        report,
    });

    const restart = (reason: string): void => {
        report(`Restarting: ${reason}`);
        void supervisor.restart();
    };
    let timer: NodeJS.Timeout | undefined;
    const extensions = ['ts', 'js', 'json', 'env', ...(serve ? [] : ['prisma'])];
    const close = watchSources(root, extensions, (file) => {
        clearTimeout(timer);
        timer = setTimeout(() => restart(`${file} changed`), DELAY_MS);
    });

    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
        process.on(signal, () => {
            // 두 번째 신호는 기다리지 않겠다는 뜻이다. 자식은 아래의 `exit` 에서 끝낸다.
            if (stopping) process.exit(1);
            stopping = true;
            clearTimeout(timer);
            close();
            void supervisor.stop(signal).then(() => process.exit(0));
        });
    }
    process.on('exit', () => supervisor.kill());

    if (process.stdin.isTTY) {
        createInterface({ input: process.stdin }).on('line', (line) => {
            if (line.trim() === 'rs') restart('rs');
        });
    }

    report('Watching src and .env files. Type "rs" to restart, Ctrl+C to stop');
    void supervisor.restart();
}
