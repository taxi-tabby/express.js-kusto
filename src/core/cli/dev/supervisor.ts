import { spawn, type ChildProcess } from 'child_process';

/** 스스로 끝나기를 기다리는 시간. 넘으면 강제로 끝낸다. */
const STOP_TIMEOUT_MS = 5000;

const WINDOWS = process.platform === 'win32';

export interface SupervisorOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    report: (message: string) => void;
}

/**
 * Node 프로세스 여러 개를 차례로 실행하고(마지막이 서버다), 다시 시작할 때 자손까지 끝낸다.
 * 이전 것이 모두 끝난 뒤에 다음을 시작하므로 포트가 겹치지 않는다.
 */
export class Supervisor {
    private child: ChildProcess | undefined;
    /** 다시 시작할 때마다 오른다. 번호가 지난 실행은 다음 단계로 넘어가지 않는다. */
    private run = 0;
    private stopped = false;
    private queue: Promise<void> = Promise.resolve();

    /** @param steps 단계마다 `node` 에 넘길 인자 */
    constructor(
        private readonly steps: readonly (readonly string[])[],
        private readonly options: SupervisorOptions,
    ) {}

    /** 처음 시작할 때도 쓴다. 이전 프로세스가 끝나고 첫 단계가 시작되면 끝난다. */
    restart(): Promise<void> {
        const run = ++this.run;
        this.queue = this.queue.then(async () => {
            await this.end('SIGTERM');
            if (run === this.run && !this.stopped) void this.runSteps(run);
        });
        return this.queue;
    }

    /**
     * 끝낸 뒤에는 다시 시작하지 않는다.
     * @param received 터미널의 Ctrl+C 라면 `SIGINT`. Windows 는 자식도 같은 신호를 받으므로 스스로 끝나기를 기다린다.
     */
    async stop(received: NodeJS.Signals): Promise<void> {
        this.stopped = true;
        this.run++;
        await this.queue;
        await this.end(received);
    }

    /** 기다리지 않고 끝낸다. */
    kill(): void {
        if (this.child && isAlive(this.child)) killTree(this.child, 'SIGKILL');
    }

    private async runSteps(run: number): Promise<void> {
        for (const [index, args] of this.steps.entries()) {
            const child = spawn(process.execPath, args, {
                cwd: this.options.cwd,
                env: this.options.env,
                stdio: ['ignore', 'inherit', 'inherit'],
                // POSIX 에서는 프로세스 그룹을 따로 만들어야 자손까지 한꺼번에 끝낼 수 있다.
                detached: !WINDOWS,
            });
            // 먼저 끝난 자식이 남긴 자손을 치운다. 나중에 하면 같은 번호를 받은 다른 프로세스를 끝낼 수 있다.
            // Windows 에서는 부모가 끝난 뒤에 자손을 찾을 방법이 없다.
            if (!WINDOWS) child.once('exit', () => killTree(child, 'SIGKILL'));
            this.child = child;
            const result = await ended(child);
            this.child = undefined;
            if (run !== this.run) return;
            const isServer = index === this.steps.length - 1;
            if (result === 0 && !isServer) continue;
            const what = isServer ? 'The server' : `"node ${args.join(' ')}"`;
            this.options.report(`${what} ended (${result}). Waiting for a file change`);
            return;
        }
    }

    private async end(signal: NodeJS.Signals): Promise<void> {
        const { child } = this;
        if (!child || !isAlive(child)) return;
        const exit = ended(child);
        if (!(WINDOWS && signal === 'SIGINT')) killTree(child, signal);
        const timer = setTimeout(() => killTree(child, 'SIGKILL'), STOP_TIMEOUT_MS);
        await exit;
        clearTimeout(timer);
    }
}

const isAlive = (child: ChildProcess): boolean =>
    child.exitCode === null && child.signalCode === null;

/** 종료 코드나 신호. 시작하지 못하면 오류 메시지. */
function ended(child: ChildProcess): Promise<number | string> {
    return new Promise((resolve) => {
        child.once('error', (error) => resolve(error.message));
        child.once('exit', (code, signal) => resolve(code ?? signal ?? 'unknown'));
    });
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (!child.pid) return;
    if (WINDOWS) {
        // Windows 에는 신호가 없어 언제나 강제 종료다.
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
        })
            .once('error', () => child.kill())
            .unref();
        return;
    }
    try {
        process.kill(-child.pid, signal);
    } catch {
        // 이미 모두 끝났다.
    }
}
