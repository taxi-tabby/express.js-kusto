import * as fs from 'fs';
import * as path from 'path';

/** 이 폴더 안의 변경은 보지 않는다. `client` 는 `kusto db generate` 가 만들어, 보면 재시작이 끝없이 이어진다. */
const IGNORED_FOLDER = /(^|\/)node_modules(\/|$)|^src\/app\/db\/[^/]+\/client(\/|$)/;
const TEST_FILE = /\.(test|spec)\.ts$/;

/** `file` 은 프로젝트 루트 기준이고 `/` 로 나눈 경로다. */
export function isSource(file: string, extensions: readonly string[]): boolean {
    return (
        extensions.includes(path.posix.extname(file).slice(1)) &&
        !IGNORED_FOLDER.test(file) &&
        !TEST_FILE.test(file)
    );
}

type OnChange = (file: string) => void;

/**
 * `src` 의 소스와 루트의 `.env*` 를 감시한다. 돌려준 함수를 부르면 멈춘다. 저장 한 번에 여러 번 부를 수 있다.
 */
export function watchSources(
    root: string,
    extensions: readonly string[],
    onChange: OnChange,
): () => void {
    const env = fs.watch(root, (_event, name) => {
        if (name?.startsWith('.env')) onChange(name);
    });
    env.on('error', reportError);
    // Node 20 의 Linux 재귀 감시는 새 파일로 바꿔치기하는 저장(vim, `sed -i`)이 두 번 이어지면 그 파일을
    // 놓친다. 반대로 Windows 에서 하위 폴더를 하나씩 감시하면 그 상위 폴더의 이름을 바꿀 수 없다.
    const native = process.platform === 'win32' || process.platform === 'darwin';
    const closeSource = (native ? watchRecursive : watchFolders)(root, extensions, onChange);
    return () => {
        env.close();
        closeSource();
    };
}

function reportError(error: Error): void {
    console.error(`[kusto dev] File watching failed: ${error.message}`);
}

function isFolder(target: string): boolean {
    return fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function sourcesIn(root: string, folder: string, extensions: readonly string[]): string[] {
    if (IGNORED_FOLDER.test(folder)) return [];
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(path.join(root, folder), { withFileTypes: true });
    } catch {
        return []; // 읽기 전에 지워졌다.
    }
    return entries.flatMap((entry) => {
        const name = `${folder}/${entry.name}`;
        if (entry.isDirectory()) return sourcesIn(root, name, extensions);
        return isSource(name, extensions) ? [name] : [];
    });
}

function watchRecursive(
    root: string,
    extensions: readonly string[],
    onChange: OnChange,
): () => void {
    const watcher = fs.watch(path.join(root, 'src'), { recursive: true }, (event, name) => {
        if (!name) return;
        const file = `src/${name.replace(/\\/g, '/')}`;
        if (isSource(file, extensions)) return onChange(file);
        // 폴더째 옮기면 안의 파일은 알려 주지 않는다. 사라진 이름은 폴더였는지 알 수 없어 확장자로 짐작한다.
        if (event !== 'rename' || IGNORED_FOLDER.test(file)) return;
        const target = path.join(root, file);
        if (isFolder(target)) sourcesIn(root, file, extensions).forEach(onChange);
        else if (!path.extname(file) && !fs.existsSync(target)) onChange(file);
    });
    watcher.on('error', reportError);
    return () => watcher.close();
}

/** 폴더마다 하나씩 감시한다. 폴더의 감시자는 그 안의 파일이 바뀌거나 바꿔치기되는 것을 모두 본다. */
function watchFolders(root: string, extensions: readonly string[], onChange: OnChange): () => void {
    const watchers = new Map<string, fs.FSWatcher>();

    const drop = (folder: string): boolean => {
        const known = watchers.has(folder);
        for (const [name, watcher] of watchers) {
            if (name !== folder && !name.startsWith(`${folder}/`)) continue;
            watcher.close();
            watchers.delete(name);
        }
        return known;
    };
    const add = (folder: string): void => {
        if (IGNORED_FOLDER.test(folder)) return;
        const target = path.join(root, folder);
        try {
            const watcher = fs.watch(target, (event, name) => {
                if (!name) return;
                const file = `${folder}/${name}`;
                if (isSource(file, extensions)) return onChange(file);
                if (event !== 'rename') return;
                // 같은 이름으로 다시 만든 폴더일 수 있으니 예전 감시자는 버린다.
                const removed = drop(file);
                if (isFolder(path.join(root, file))) {
                    // 감시를 먼저 시작해야 그사이에 생긴 파일을 놓치지 않는다.
                    add(file);
                    sourcesIn(root, file, extensions).forEach(onChange);
                } else if (removed) onChange(file);
            });
            watcher.on('error', () => drop(folder));
            watchers.set(folder, watcher);
            for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
                if (entry.isDirectory()) add(`${folder}/${entry.name}`);
            }
        } catch (error) {
            // 감시하기 전에 지워진 폴더는 넘어간다. 감시자 수 한도(ENOSPC) 같은 것은 알려야 한다.
            if (fs.existsSync(target)) throw error;
            drop(folder);
        }
    };
    add('src');
    return () => void drop('src');
}
