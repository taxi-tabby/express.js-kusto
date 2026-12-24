import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadEnvFiles } from '@lib/config/envFiles';
import { isDevelopmentEnvironment } from '@lib/config/environmentLoader';

/**
 * 우선순위: 실제 환경변수 > .env.dev/.env.prod > .env.
 * 예전에는 .env.dev/.env.prod 가 실제 환경변수까지 덮어써서
 * `DEFAULT__KUSTO_RDB_URL=<staging> npm run start` 가 파일의 DB 에 붙었다.
 */
describe('loadEnvFiles', () => {
    let cwd: string;
    const write = (name: string, body: string) => fs.writeFileSync(path.join(cwd, name), body);

    beforeEach(() => {
        cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kusto-env-'));
    });
    afterEach(() => {
        fs.rmSync(cwd, { recursive: true, force: true });
    });

    it('실제 환경변수는 어느 파일로도 바뀌지 않는다', () => {
        write('.env', 'DB=from-env\nNODE_ENV=development\n');
        write('.env.dev', 'DB=from-env-dev\n');
        const env: NodeJS.ProcessEnv = { DB: 'from-shell' };
        loadEnvFiles({ cwd, env });
        expect(env.DB).toBe('from-shell');
    });

    it('환경별 파일이 .env 를 덮어쓴다', () => {
        write('.env', 'A=1\nB=1\n');
        write('.env.prod', 'B=2\n');
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'production' };
        const result = loadEnvFiles({ cwd, env });
        expect(env.A).toBe('1');
        expect(env.B).toBe('2');
        expect(result.loaded.map((f) => path.basename(f))).toEqual(['.env', '.env.prod']);
        expect(result.missing).toEqual([]);
    });

    it('.env 에 적힌 NODE_ENV 로 환경별 파일을 고른다', () => {
        write('.env', 'NODE_ENV=production\n');
        write('.env.dev', 'WHICH=dev\n');
        write('.env.prod', 'WHICH=prod\n');
        const env: NodeJS.ProcessEnv = {};
        loadEnvFiles({ cwd, env });
        expect(env.NODE_ENV).toBe('production');
        expect(env.WHICH).toBe('prod');
    });

    it('development/production 이 아닌 환경에서는 .env 만 읽는다', () => {
        write('.env', 'WHICH=base\n');
        write('.env.dev', 'WHICH=dev\n');
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'staging' };
        expect(loadEnvFiles({ cwd, env })).toEqual({
            loaded: [path.join(cwd, '.env')],
            missing: [],
        });
        expect(env.WHICH).toBe('base');
    });

    it('다시 부르면 파일에서 온 값은 새 내용으로 바뀌고 실제 환경변수는 그대로다', () => {
        write('.env', 'FILE_VALUE=old\nSHELL_VALUE=file\n');
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', SHELL_VALUE: 'shell' };
        loadEnvFiles({ cwd, env });
        write('.env', 'FILE_VALUE=new\nSHELL_VALUE=file2\n');
        loadEnvFiles({ cwd, env });
        expect(env.FILE_VALUE).toBe('new');
        expect(env.SHELL_VALUE).toBe('shell');
    });

    it('파일에서 온 값을 실행 중에 코드가 바꿨으면 그 값을 지킨다', () => {
        write('.env', 'FLAG=file\n');
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
        loadEnvFiles({ cwd, env });
        env.FLAG = 'set-by-code';
        loadEnvFiles({ cwd, env });
        expect(env.FLAG).toBe('set-by-code');
    });

    it('파일이 없으면 던지지 않고 빠진 파일을 알려 준다', () => {
        const env: NodeJS.ProcessEnv = { NODE_ENV: 'development' };
        expect(loadEnvFiles({ cwd, env })).toEqual({
            loaded: [],
            missing: [path.join(cwd, '.env'), path.join(cwd, '.env.dev')],
        });
    });
});

describe('isDevelopmentEnvironment', () => {
    it('정확히 development 일 때만 참이다', () => {
        expect(isDevelopmentEnvironment({ NODE_ENV: 'development' })).toBe(true);
        for (const value of ['production', 'prod', 'staging', 'test', 'Development', '']) {
            expect(isDevelopmentEnvironment({ NODE_ENV: value })).toBe(false);
        }
        expect(isDevelopmentEnvironment({})).toBe(false);
    });
});
