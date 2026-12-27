import { clearTimeout, setTimeout } from 'node:timers';
import type { LogRecord, LogSink } from './leveledLogger';
import { LogBatch, type LogBatchOptions, type LogEntry } from './logBatch';

/** {@link LogOutputs.add} 로 더하는 외부 출력. */
export interface LogOutputOptions<L extends string = string> extends LogBatchOptions {
    /** 이 레벨까지 보낸다. */
    level?: L;
}

export interface LogOutputsOptions {
    /** 쓰기로 고른 출력의 이름. null 이면 더하는 출력을 모두 쓴다. */
    selected: readonly string[] | null;
    /** 외부 출력의 기본 레벨. 연결되기 전에는 이 레벨까지만 모아 둔다. */
    level: string;
    /** 외부로 보낼 한 줄. */
    format: (record: LogRecord) => string;
    /** 고른 출력이 하나도 연결되지 않으면 대신 쓴다. */
    fallback?: LogSink;
    report: (text: string) => void;
}

/** 연결을 기다리며 모아 두는 한도. 확장을 싣지 않는 스크립트에서도 로그가 보이도록 시간도 제한한다. */
const HELD_LINES = 10_000;
const HELD_MS = 30_000;

/**
 * 외부로 보내는 출력들. 연결되기 전의 로그는 모아 두었다가 넘기고, 고른 출력이 하나도 연결되지 않으면
 * 콘솔에 쓴다. 외부 출력만 골랐을 때 부팅 로그가 사라지지 않게 하기 위해서다.
 */
export class LogOutputs {
    private readonly batches = new Map<LogSink, LogBatch>();
    /** 골랐지만 아직 연결되지 않은 이름. */
    private readonly awaited: Set<string>;
    /** null 이면 더는 기다리지 않는다. */
    private held: { line: string; entry: LogEntry }[] | null = [];
    private readonly holdTimer: NodeJS.Timeout;
    private usingFallback = false;
    private abandoned = false;

    constructor(
        private readonly sinks: LogSink[],
        private readonly options: LogOutputsOptions,
        private readonly allows: (limit: string, level: string) => boolean,
    ) {
        this.awaited = new Set(options.selected);
        if (options.selected && this.awaited.size === 0) this.held = null;
        this.holdTimer = setTimeout(() => this.ready(), HELD_MS);
        this.holdTimer.unref();
    }

    isSelected(name: string): boolean {
        return this.options.selected?.includes(name.toLowerCase()) ?? true;
    }

    /** 고르지 않은 출력이면 더하지 않고 false. */
    add(output: LogOutputOptions): boolean {
        const { level = this.options.level } = output;
        const batch = new LogBatch(output, this.options.report);
        const { name } = batch;
        if (this.sinks.some((sink) => sink.name === name)) {
            throw new Error(`Log output '${name}' already exists`);
        }
        if (!this.allows(level, level)) throw new Error(`Unknown log level '${level}'`);
        if (!this.isSelected(name)) return false;

        const sink: LogSink = {
            name,
            level,
            silent: false,
            write: (_line, toEntry) => {
                if (this.abandoned) this.leave(sink, [toEntry()]);
                else batch.push(toEntry());
                return true;
            },
            // 보내기 시작할 뿐이다. 다 보낼 때까지는 drain 이 기다린다.
            flush: () => {
                batch.flush();
                return true;
            },
            close: () => {
                this.batches.delete(sink);
                this.detach(sink);
                this.leave(sink, batch.close());
            },
        };
        this.batches.set(sink, batch);
        this.sinks.push(sink);
        for (const { entry } of this.held ?? []) {
            if (this.allows(level, entry.level)) batch.push(entry);
        }
        if (this.usingFallback) this.detach(this.options.fallback!);
        this.usingFallback = false;
        // 이름을 고르지 않았으면 무엇이 더 연결될지 모르므로 ready() 까지 모은다.
        if (this.awaited.delete(name) && this.awaited.size === 0) this.release();
        return true;
    }

    /** 연결을 기다리며 이 레벨의 로그를 모으고 있는지. */
    holds(level: string): boolean {
        return this.held !== null && this.allows(this.options.level, level);
    }

    hold(line: string, entry: LogEntry): void {
        this.held?.push({ line, entry });
        if (this.held && this.held.length > HELD_LINES) this.ready();
    }

    /** 더 기다리지 않는다. 연결되지 않은 이름을 알리고, 쓸 곳이 없으면 모아 둔 로그를 콘솔에 쓴다. */
    ready(): void {
        const held = this.release();
        if (this.awaited.size === 0) return;
        const names = [...this.awaited].map((name) => `'${name}'`).join(', ');
        this.awaited.clear();
        const { fallback, report } = this.options;
        this.usingFallback = this.sinks.length === 0 && fallback !== undefined;
        report(
            `LOG_OUTPUTS: ${names} not connected${this.usingFallback ? `, using ${fallback!.name}` : ''}`,
        );
        if (!this.usingFallback) return;
        this.sinks.push(fallback!);
        if (fallback!.silent) return;
        for (const { line, entry } of held) {
            if (this.allows(fallback!.level, entry.level)) fallback!.write(line, () => entry);
        }
    }

    get active(): boolean {
        return this.batches.size > 0;
    }

    async drain(timeoutMs: number): Promise<boolean> {
        const batches = [...this.batches.values()];
        return (await Promise.all(batches.map((batch) => batch.drain(timeoutMs)))).every(Boolean);
    }

    /** 프로세스가 지금 끝난다. 보내지 못한 로그와 뒤에 오는 로그를 {@link leave} 한다. */
    abandon(): void {
        this.ready();
        for (const [sink, batch] of this.batches) this.leave(sink, batch.close());
        this.abandoned = true;
    }

    /** 보내지 못한 로그를 stderr 에 남긴다. 콘솔이나 파일에도 쓴 로그는 개수만 알린다. */
    private leave(from: LogSink, entries: readonly LogEntry[]): void {
        const others = this.sinks.filter(
            (sink) => sink !== from && !this.batches.has(sink) && !sink.silent && !sink.only,
        );
        const lost = entries.filter(
            ({ level }) => !others.some((sink) => this.allows(sink.level, level)),
        );
        lost.forEach(({ line }) => process.stderr.write(`${line}\n`));
        const kept = entries.length - lost.length;
        if (kept > 0 && !this.abandoned) {
            this.options.report(`Log output '${from.name}': ${kept} log line(s) not sent`);
        }
    }

    private release() {
        clearTimeout(this.holdTimer);
        const held = this.held ?? [];
        this.held = null;
        return held;
    }

    private detach(sink: LogSink): void {
        const index = this.sinks.indexOf(sink);
        if (index !== -1) this.sinks.splice(index, 1);
    }
}
