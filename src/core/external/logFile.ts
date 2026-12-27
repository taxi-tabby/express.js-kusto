import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers';
import { createGzip } from 'node:zlib';

/** 이만큼 모이면 틱이 끝나기를 기다리지 않고 쓴다. */
const MAX_PENDING_CHARS = 64 * 1024;

const SIZE_UNITS: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

/** `20m`, `512k`, `1g`, 바이트 수. `0` 은 제한 없음(Infinity). 읽을 수 없으면 null. */
export function parseLogSize(raw: string): number | null {
    const match = /^(\d+(?:\.\d+)?)([kmg]?)$/i.exec(raw.trim());
    if (!match) return null;
    return Number(match[1]) * SIZE_UNITS[match[2]!.toLowerCase()]! || Infinity;
}

/** 오늘 말고 며칠 치를 둘지(`days`), 또는 파일 몇 개를 둘지(`files`). 둘 다 없으면 지우지 않는다. */
export interface LogRetention {
    days?: number;
    files?: number;
}

/** `30d`(일수) 또는 `14`(파일 수). `0` 은 지우지 않음. 읽을 수 없으면 null. */
export function parseLogRetention(raw: string): LogRetention | null {
    const match = /^(\d+)(d?)$/i.exec(raw.trim());
    if (!match) return null;
    const amount = Number(match[1]);
    if (amount === 0) return {};
    return match[2] ? { days: amount } : { files: amount };
}

/** 로컬 시각 `YYYY-MM-DD HH:mm:ss.SSS`. 앞 10자가 로그 파일의 날짜다. */
export function formatTimestamp(date: Date): string {
    const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
    return (
        `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    );
}

const formatDay = (date: Date): string => formatTimestamp(date).slice(0, 10);

/** 폴더가 없을 때만 만든다. Windows 에서는 이미 있는 드라이브 루트에 mkdir 를 하면 실패한다. */
export function ensureDirectory(dir: string): void {
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

export interface LogFileOptions {
    dirname: string;
    /** `%DATE%` 가 있으면 날짜와 크기에 따라 나눈다. 없으면 한 파일에 계속 쓴다. */
    filename: string;
    maxSize?: number;
    retention?: LogRetention;
    /** 쓰기, 압축, 삭제가 실패했을 때. 쓰기 실패가 이어지면 처음 한 번만 부른다. */
    onError: (err: Error) => void;
    /** 새 파일을 열었을 때(첫 쓰기, 날짜나 크기로 넘어갈 때). */
    onOpen?: () => void;
    now?: () => Date;
}

interface LogFileEntry {
    name: string;
    day: string;
    index: number;
    archived: boolean;
}

const byAge = (a: LogFileEntry, b: LogFileEntry): number =>
    a.day === b.day ? a.index - b.index : a.day < b.day ? -1 : 1;

const isCode = (err: unknown, ...codes: string[]): boolean =>
    codes.includes((err as NodeJS.ErrnoException)?.code ?? '');

/**
 * 이어 쓰는 로그 파일. 날짜별 파일은 `2026-12-27.log`, 크기를 넘으면 `2026-12-27.log.1`, `.2` 로
 * 이어지고, 다 쓴 파일은 `.gz` 로 압축한다.
 *
 * 동기로 쓴다. 틱의 첫 줄은 바로 쓰고 같은 틱의 나머지는 모아 한 번에 쓴다. 그래서 `process.exit()`
 * 에서 잃을 줄이 없고(로거가 `exit` 에서 {@link flush} 를 부른다), 강제로 죽어도 첫 줄은 남는다. 여러 프로세스가 같은 폴더에 써도 되게, 상태를 따로
 * 저장하지 않고 폴더의 파일 이름과 실제 크기로 판단한다.
 */
export class LogFile {
    /** true 면 모으지 않고 바로 쓴다. `exit` 중이거나 {@link close} 한 뒤에는 나중에 써 줄 곳이 없다. */
    sync = false;

    private readonly options: LogFileOptions;
    private readonly now: () => Date;
    private readonly maxSize: number;
    /** 날짜로 나누는 파일의 이름. 나누지 않으면 null. */
    private readonly pattern: RegExp | null;
    private pending = '';
    private scheduled = false;
    private failing = false;
    private current: { fd: number; day: string; name: string } | null = null;

    constructor(options: LogFileOptions) {
        this.options = options;
        this.now = options.now ?? (() => new Date());
        this.maxSize = options.maxSize ?? Infinity;
        const [prefix, suffix] = options.filename
            .split('%DATE%')
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        this.pattern =
            suffix === undefined
                ? null
                : new RegExp(
                      `^${prefix}(\\d{4}-\\d\\d-\\d\\d)${suffix}(?:\\.(\\d+))?(\\.gz(?:\\.tmp)?)?$`,
                  );
    }

    write(text: string): void {
        this.pending += text;
        if (this.sync || !this.scheduled || this.pending.length > MAX_PENDING_CHARS) this.flush();
        if (this.sync || this.scheduled) return;
        this.scheduled = true;
        // 이것 때문에 프로세스가 더 돌지는 않게 한다. 남은 줄은 `exit` 에서 쓴다.
        setImmediate(() => {
            this.scheduled = false;
            this.flush();
        }).unref();
    }

    /** 모은 줄을 쓴다. 쓰지 못하면 그 줄을 버리고 false. 던지지 않는다. */
    flush(): boolean {
        if (!this.pending) return true;
        const text = this.pending;
        this.pending = '';
        try {
            fs.writeFileSync(this.open(), text);
            this.failing = false;
            return true;
        } catch (err) {
            this.release();
            if (!this.failing) {
                this.failing = true;
                this.options.onError(err as Error);
            }
            return false;
        }
    }

    /** 남은 줄을 쓰고 파일을 놓는다. 다시 쓰면 다시 열고, 그때부터는 모으지 않는다. */
    close(): void {
        this.sync = true;
        this.flush();
        this.release();
    }

    private release(): void {
        if (!this.current) return;
        const { fd } = this.current;
        this.current = null;
        try {
            fs.closeSync(fd);
        } catch {
            // 이미 닫혔다.
        }
    }

    /** 지금 써야 할 파일의 디스크립터. 날짜나 크기가 넘어갔거나 파일이 지워졌으면 새로 연다. */
    private open(): number {
        const day = formatDay(this.now());
        let finished: string | null = null;
        if (this.current) {
            const { size, nlink } = fs.fstatSync(this.current.fd);
            const done = this.pattern !== null && (day !== this.current.day || size > this.maxSize);
            if (nlink > 0 && !done) return this.current.fd;
            if (done) finished = this.current.name;
            this.release();
        }

        ensureDirectory(this.options.dirname);
        const { fd, name } = this.openNext(day);
        this.current = { fd, day, name };
        if (finished && finished !== name) void this.archive(finished);
        this.removeExpired();
        this.options.onOpen?.();
        return fd;
    }

    private openNext(day: string): { fd: number; name: string } {
        for (;;) {
            const name = this.pattern ? this.pickName(day) : this.options.filename;
            const file = path.join(this.options.dirname, name);
            const fd = fs.openSync(file, 'a');
            if (!this.pattern || !fs.existsSync(`${file}.gz`)) return { fd, name };
            // 고르고 여는 사이에 다른 프로세스가 압축하고 지운 파일을 되살렸다. 다음 번호를 쓴다.
            const empty = fs.fstatSync(fd).size === 0;
            fs.closeSync(fd);
            if (empty) fs.rmSync(file, { force: true });
        }
    }

    /** 그날의 마지막 파일. 이미 압축됐거나 가득 찼으면 다음 번호. */
    private pickName(day: string): string {
        const today = this.entries().filter((entry) => entry.day === day);
        const base = this.options.filename.replace('%DATE%', () => day);
        const nameOf = (index: number): string => (index === 0 ? base : `${base}.${index}`);
        if (today.length === 0) return base;

        const last = Math.max(...today.map((entry) => entry.index));
        const archived = today.some((entry) => entry.index === last && entry.archived);
        return archived || this.sizeOf(nameOf(last)) > this.maxSize
            ? nameOf(last + 1)
            : nameOf(last);
    }

    private sizeOf(name: string): number {
        const stat = fs.statSync(path.join(this.options.dirname, name), { throwIfNoEntry: false });
        // 목록을 읽은 뒤 다른 프로세스가 압축하고 지웠다. 그 번호는 다시 쓰지 않는다.
        return stat ? stat.size : Infinity;
    }

    private entries(): LogFileEntry[] {
        return fs.readdirSync(this.options.dirname).flatMap((name) => {
            const match = this.pattern?.exec(name);
            if (!match) return [];
            return [{ name, day: match[1]!, index: Number(match[2] ?? 0), archived: !!match[3] }];
        });
    }

    /** 다 쓴 파일을 압축한다. 중간에 끊겨도 원본이 남도록 다른 이름에 쓴 뒤 바꾼다. */
    private async archive(name: string): Promise<void> {
        const source = path.join(this.options.dirname, name);
        const target = `${source}.gz`;
        const temporary = `${target}.tmp`;
        try {
            const input = fs.createReadStream(source);
            // wx: 같은 파일을 압축하고 있는 다른 프로세스가 있으면 그쪽에 맡긴다.
            const output = fs.createWriteStream(temporary, { flags: 'wx' });
            await pipeline(input, createGzip(), output);
            // 이미 있는 압축본은 덮어쓰지 않는다. 읽은 뒤에 늘어난 원본도 지우지 않는다.
            const { size } = await fs.promises.stat(source);
            if (fs.existsSync(target) || size !== input.bytesRead) {
                await fs.promises.rm(temporary, { force: true });
                return;
            }
            await fs.promises.rename(temporary, target);
            await fs.promises.unlink(source);
        } catch (err) {
            if (isCode(err, 'EEXIST')) return;
            await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
            // 다른 프로세스가 먼저 압축하고 지웠다.
            if (!isCode(err, 'ENOENT')) this.options.onError(err as Error);
        }
    }

    /** 보관 기간이나 개수를 넘긴 파일을 지운다. 이 파일과 이름 규칙이 같은 것만 대상이다. 던지지 않는다. */
    removeExpired(): void {
        const { days, files } = this.options.retention ?? {};
        if (!this.pattern || (!days && !files)) return;

        let entries: LogFileEntry[];
        try {
            entries = this.entries();
        } catch (err) {
            this.options.onError(err as Error);
            return;
        }
        let expired: LogFileEntry[] = [];
        if (days) {
            const today = this.now();
            const oldest = formatDay(
                new Date(today.getFullYear(), today.getMonth(), today.getDate() - days),
            );
            expired = entries.filter((entry) => entry.day < oldest);
        } else if (files) {
            const keyOf = (entry: LogFileEntry): string => `${entry.day}.${entry.index}`;
            const kept = new Set([...new Set(entries.sort(byAge).map(keyOf))].slice(-files));
            expired = entries.filter((entry) => !kept.has(keyOf(entry)));
        }
        for (const { name } of expired) {
            if (name === this.current?.name) continue;
            try {
                fs.unlinkSync(path.join(this.options.dirname, name));
            } catch (err) {
                if (!isCode(err, 'ENOENT')) this.options.onError(err as Error);
            }
        }
    }
}
