import { clearTimeout, setTimeout } from 'node:timers';

/** 외부로 보낼 로그 한 건. */
export interface LogEntry {
    /** 로그를 남긴 시각(epoch ms). */
    readonly time: number;
    readonly level: string;
    /** 민감정보를 가린 한 줄짜리 JSON. */
    readonly line: string;
}

export interface LogBatchOptions {
    /** `LOG_OUTPUTS` 에 적는 이름. */
    name: string;
    /**
     * 한 묶음을 보낸다. 거부하면 같은 묶음을 나중에 다시 보내므로 같은 로그가 두 번 갈 수 있다.
     * 다시 보내도 소용없는 오류에는 `retryable: false` 를 단다: 그 묶음은 버린다.
     * `signal` 은 {@link sendTimeoutMs} 를 넘기거나 출력을 닫으면 중단된다.
     */
    send(entries: readonly LogEntry[], signal: AbortSignal): Promise<void>;
    /** 이만큼 모이거나 {@link intervalMs} 가 지나면 보낸다. */
    maxEntries?: number;
    /** 한 묶음의 크기(UTF-8). 한 건마다 {@link entryOverheadBytes} 를 더해 센다. */
    maxBytes?: number;
    entryOverheadBytes?: number;
    /** 한 줄이 이보다 길면 자른다. 잘린 줄은 JSON 이 아니다. */
    maxEntryBytes?: number;
    /** 보내지 못한 로그를 이만큼까지 갖고 있고, 넘으면 오래된 것부터 버린다. */
    maxQueuedBytes?: number;
    intervalMs?: number;
    sendTimeoutMs?: number;
    /** 처음 다시 보낼 때까지의 간격. 실패할 때마다 두 배가 되고 30초를 넘지 않는다. */
    retryMs?: number;
}

const MAX_RETRY_MS = 30_000;
const REPORT_INTERVAL_MS = 60_000;
const TRUNCATED = '...[truncated]';
/** 이보다 긴 타이머는 Node 가 1ms 로 바꾼다. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** 끝나기 전에는 간격을 늘리지 않고 다시 보낸다. */
const DRAIN_RETRY_MS = 500;
const MB = 1024 * 1024;

const errorText = (err: unknown): string => {
    const { name, message } = (err ?? {}) as Partial<Error>;
    return name && message ? `${name}: ${message}` : (message ?? String(err));
};

/** UTF-8 로 `limit` 바이트까지 자른다. 글자 중간에서 자르지 않는다. */
function truncate(line: string, limit: number): string {
    const bytes = Buffer.from(line);
    if (bytes.length <= limit) return line;
    let end = Math.max(0, limit - TRUNCATED.length);
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
    return bytes.toString('utf8', 0, end) + TRUNCATED;
}

/**
 * 로그를 모아 한 묶음씩 차례로 보낸다. 실패하면 간격을 늘려 가며 같은 묶음부터 다시 보낸다.
 * 타이머는 프로세스를 붙잡지 않는다. 끝나기 전에 {@link drain} 을 기다린다.
 */
export class LogBatch {
    readonly name: string;
    private readonly options: Required<LogBatchOptions>;
    private readonly report: (text: string) => void;

    private queue: { entry: LogEntry; bytes: number }[] = [];
    private queuedBytes = 0;
    private inFlight: { entry: LogEntry; bytes: number }[] = [];
    private abort?: AbortController | undefined;
    private timer?: NodeJS.Timeout | undefined;
    private draining = 0;
    private failures = 0;
    private closed = false;
    private idle: (() => void)[] = [];
    private lost = 0;
    private reportedLost = 0;
    private lostReportedAt = -Infinity;

    constructor(options: LogBatchOptions, report: (text: string) => void) {
        const { name } = options;
        const refuse = (text: string): never => {
            throw new Error(`Log output '${name}': ${text}`);
        };
        if (typeof name !== 'string' || name === '') refuse('name must be a non-empty string');
        if (typeof options.send !== 'function') refuse('send must be a function');

        const limits = {
            maxEntries: 1000,
            maxBytes: MB,
            entryOverheadBytes: 0,
            maxEntryBytes: MB / 4,
            maxQueuedBytes: 16 * MB,
            intervalMs: 1000,
            sendTimeoutMs: 30_000,
            retryMs: 1000,
        };
        const least: Partial<typeof limits> = {
            entryOverheadBytes: 0,
            intervalMs: 0,
            maxEntryBytes: 64,
        };
        for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
            const value = options[key];
            if (value === undefined) continue;
            const min = least[key] ?? 1;
            const max = key.endsWith('Ms') ? MAX_TIMER_MS : Number.MAX_SAFE_INTEGER;
            if (!(value >= min && value <= max)) {
                refuse(`${key} must be a number from ${min} to ${max}`);
            }
            limits[key] = value;
        }
        this.name = name.toLowerCase();
        // 원래 객체의 메서드로 불러야 클래스로 만든 출력도 쓸 수 있다.
        this.options = {
            name,
            send: (entries, signal) => options.send(entries, signal),
            ...limits,
        };
        this.report = (text) => report(`Log output '${name}': ${text}`);
    }

    get pending(): number {
        return this.queue.length + this.inFlight.length;
    }

    push(entry: LogEntry): void {
        const { maxEntryBytes, entryOverheadBytes, intervalMs } = this.options;
        const line = truncate(entry.line, maxEntryBytes);
        const bytes = Buffer.byteLength(line) + entryOverheadBytes;
        this.queue.push({ entry: line === entry.line ? entry : { ...entry, line }, bytes });
        this.queuedBytes += bytes;
        this.trim();
        // 실패한 뒤에는 정해 둔 다음 시도까지 기다린다.
        if (this.failures === 0 && (this.draining > 0 || this.full())) this.wake();
        else this.schedule(intervalMs);
    }

    /** 간격을 기다리지 않고 보내기 시작한다. */
    flush(): void {
        if (this.failures === 0) this.wake();
    }

    /** 남은 로그를 모두 보낸다. 시간을 넘기거나 버린 것이 있으면 false. */
    async drain(timeoutMs: number): Promise<boolean> {
        const lost = this.lost;
        if (this.pending > 0) {
            this.draining++;
            let deadline: NodeJS.Timeout | undefined;
            await Promise.race([
                new Promise<void>((resolve) => {
                    this.idle.push(resolve);
                    this.wake();
                }),
                new Promise<void>((resolve) => {
                    deadline = setTimeout(resolve, Math.min(timeoutMs, MAX_TIMER_MS));
                }),
            ]);
            clearTimeout(deadline);
            this.draining--;
        }
        return this.pending === 0 && lost === this.lost;
    }

    /** 멈추고, 보냈는지 확인하지 못한 로그를 돌려준다. */
    close(): LogEntry[] {
        this.closed = true;
        clearTimeout(this.timer);
        const left = [...this.inFlight, ...this.queue].map(({ entry }) => entry);
        this.inFlight = [];
        this.queue = [];
        this.queuedBytes = 0;
        this.abort?.abort();
        this.settleIdle();
        return left;
    }

    private full(): boolean {
        const { maxEntries, maxBytes } = this.options;
        return this.queue.length >= maxEntries || this.queuedBytes >= maxBytes;
    }

    private schedule(ms: number): void {
        if (this.timer || this.inFlight.length > 0 || this.closed) return;
        this.timer = setTimeout(() => this.wake(), ms);
        this.timer.unref();
    }

    private wake(): void {
        if (this.inFlight.length > 0 || this.closed) return;
        clearTimeout(this.timer);
        this.timer = undefined;
        void this.run();
    }

    private async run(): Promise<void> {
        while (this.queue.length > 0) {
            this.take();
            const delivered = await this.attempt();
            if (this.closed) return;
            const batch = this.inFlight;
            this.inFlight = [];
            if (!delivered) {
                this.queue = [...batch, ...this.queue];
                this.queuedBytes += batch.reduce((sum, { bytes }) => sum + bytes, 0);
                this.trim();
                const delay = Math.min(
                    this.options.retryMs * 2 ** (this.failures - 1),
                    this.draining > 0 ? DRAIN_RETRY_MS : MAX_RETRY_MS,
                );
                // 여러 서버가 같은 순간에 몰리지 않게 흩는다.
                this.schedule(delay * (0.5 + Math.random() / 2));
                return;
            }
            if (this.queue.length > 0 && this.draining === 0 && !this.full()) {
                this.schedule(this.options.intervalMs);
                return;
            }
        }
        this.settleIdle();
    }

    private settleIdle(): void {
        this.idle.splice(0).forEach((resolve) => resolve());
    }

    private take(): void {
        const { maxEntries, maxBytes } = this.options;
        let count = 0;
        let size = 0;
        // 한 건이 한도보다 커도 하나는 보낸다.
        while (count < this.queue.length && count < Math.max(1, maxEntries)) {
            const { bytes } = this.queue[count]!;
            if (count > 0 && size + bytes > maxBytes) break;
            size += bytes;
            count++;
        }
        this.inFlight = this.queue.splice(0, count);
        this.queuedBytes -= size;
    }

    /** 보냈거나, 보낼 수 없어 버렸으면 true. */
    private async attempt(): Promise<boolean> {
        const abort = new AbortController();
        this.abort = abort;
        const { send, sendTimeoutMs } = this.options;
        let timer: NodeJS.Timeout | undefined;
        try {
            const entries = this.inFlight.map(({ entry }) => entry);
            await Promise.race([
                (async () => send(entries, abort.signal))(),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(new Error(`no answer in ${sendTimeoutMs} ms`));
                        abort.abort();
                    }, sendTimeoutMs);
                    timer.unref();
                }),
            ]);
            if (this.closed) return true;
            if (this.failures > 0) this.report('sending works again');
            this.failures = 0;
            this.reportLost('the queue was full', true);
            return true;
        } catch (err) {
            if (this.closed) return true;
            if ((err as { retryable?: unknown } | null)?.retryable === false) {
                this.failures = 0;
                this.lost += this.inFlight.length;
                this.reportLost(errorText(err), true);
                return true;
            }
            if (++this.failures === 1) this.report(`sending failed, will retry: ${errorText(err)}`);
            return false;
        } finally {
            clearTimeout(timer);
            this.abort = undefined;
        }
    }

    /** 한도를 넘으면 오래된 것부터 버린다. 로그마다 배열을 옮기지 않도록 여유를 두고 버린다. */
    private trim(): void {
        const { maxQueuedBytes } = this.options;
        if (this.queuedBytes <= maxQueuedBytes) return;
        let count = 0;
        while (this.queuedBytes > maxQueuedBytes * 0.9 && count < this.queue.length - 1) {
            this.queuedBytes -= this.queue[count]!.bytes;
            count++;
        }
        if (count === 0) return;
        this.queue.splice(0, count);
        this.lost += count;
        this.reportLost('the queue was full', false);
    }

    private reportLost(reason: string, now: boolean): void {
        const count = this.lost - this.reportedLost;
        if (count === 0) return;
        if (!now && Date.now() - this.lostReportedAt < REPORT_INTERVAL_MS) return;
        this.reportedLost = this.lost;
        this.lostReportedAt = Date.now();
        this.report(`${count} log line(s) dropped: ${reason}`);
    }
}
