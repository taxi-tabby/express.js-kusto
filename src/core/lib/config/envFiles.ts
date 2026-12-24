import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'dotenv';

/**
 * `.env` 파일 로딩의 단일 출처. 우선순위: 실제 환경변수 > `.env.dev`/`.env.prod` > `.env`.
 *
 * 서버 진입점, PrismaManager, `kusto db` CLI 가 모두 이 함수를 쓴다. 파일이 실제 환경변수를
 * 덮어쓰면 `DEFAULT__KUSTO_RDB_URL=<staging> npm run start` 가 파일에 적힌 DB 에 붙는다.
 *
 * 로거에 의존하지 않는다 — 로거 설정(LOG_*)도 이 파일들에서 오므로 로거보다 먼저 불려야 한다.
 */
export interface EnvFilesResult {
    loaded: string[];
    missing: string[];
}

/**
 * 환경 객체마다 이 모듈이 파일에서 넣은 값. 지금 값이 여기 적힌 값과 다르면
 * 셸이나 코드가 정한 값이므로 건드리지 않는다.
 */
const appliedValues = new WeakMap<object, Map<string, string>>();

function environmentFileName(nodeEnv: string | undefined): string | undefined {
    const value = nodeEnv?.toLowerCase();
    if (!value || value === 'development') return '.env.dev';
    if (value === 'production' || value === 'prod') return '.env.prod';
    return undefined;
}

export function loadEnvFiles(
    options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): EnvFilesResult {
    const cwd = options.cwd ?? process.cwd();
    const env = options.env ?? process.env;
    const applied = appliedValues.get(env) ?? new Map<string, string>();
    appliedValues.set(env, applied);
    const isSetOutsideFiles = (key: string): boolean =>
        env[key] !== undefined && env[key] !== applied.get(key);

    const result: EnvFilesResult = { loaded: [], missing: [] };
    const values: Record<string, string> = {};
    const read = (fileName: string): void => {
        const filePath = path.join(cwd, fileName);
        if (!fs.existsSync(filePath)) {
            result.missing.push(filePath);
            return;
        }
        Object.assign(values, parse(fs.readFileSync(filePath)));
        result.loaded.push(filePath);
    };

    read('.env');
    const nodeEnv = isSetOutsideFiles('NODE_ENV') ? env.NODE_ENV : values.NODE_ENV;
    const environmentFile = environmentFileName(nodeEnv);
    if (environmentFile) read(environmentFile);

    for (const [key, value] of Object.entries(values)) {
        if (isSetOutsideFiles(key)) continue;
        env[key] = value;
        applied.set(key, value);
    }
    return result;
}
