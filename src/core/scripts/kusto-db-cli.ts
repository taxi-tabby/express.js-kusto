#!/usr/bin/env node
// filepath: r:\project\express.js-kusto\src\core\scripts\kusto-db-cli.ts

// 경로 별칭(@lib 등)을 ts-node 런타임에서 해석할 수 있도록 등록. (앱 진입점 src/index.ts 와 동일)
import * as path from 'path';
import { registerModuleAliases } from '../external/moduleAliases';
import { isInstalledPackage, resolveProjectRoot } from '../external/projectRoot';

const CORE_DIR = path.resolve(__dirname, '..');
const IS_PACKAGE = isInstalledPackage(CORE_DIR);
// npm 패키지의 import 는 이미 상대 경로다.
if (!IS_PACKAGE) registerModuleAliases(resolveProjectRoot(CORE_DIR));

import { Command } from 'commander';
import * as fs from 'fs';
import { spawn } from 'child_process';
import * as readline from 'readline';
import { folderNameToEnvVarName } from '@lib/data/database/dbNaming';
import { resolveDatabaseUrl } from '@lib/data/database/databaseUrl';
import { loadEnvFiles } from '@lib/config/envFiles';

/** 임시 prisma 설정이 DB 주소를 읽는 환경변수. 주소를 파일에 적으면 중단됐을 때 비밀번호가 디스크에 남는다. */
const CLI_DATABASE_URL_ENV = 'KUSTO_CLI_DATABASE_URL';

/** 오류를 알리고 종료 코드를 1 로 정한다 — 배포 스크립트가 실패를 알 수 있어야 한다. */
function fail(message: string): void {
    console.error(message);
    process.exitCode = 1;
}

/** 파일 경로 옵션. 패키지의 `kusto` 는 프로젝트 루트로 옮겨 가므로, 그 전에 사용자가 있던 폴더를 기준으로 푼다. */
const filePath = (value: string): string => (IS_PACKAGE ? path.resolve(value) : value);

const errorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

/** DB 마다 작업을 실행한다. 하나가 실패해도 나머지는 계속하고, 실패가 있으면 종료 코드가 1 이 된다. */
async function forEachDatabase(
    dbs: string[],
    failure: string,
    work: (db: string) => Promise<void>,
): Promise<void> {
    const failed: string[] = [];
    for (const db of dbs) {
        try {
            await work(db);
        } catch (error) {
            failed.push(db);
            fail(`❌ ${failure} for ${db}: ${errorMessage(error)}`);
        }
    }
    if (failed.length > 0 && dbs.length > 1) {
        fail(`❌ ${failed.length} of ${dbs.length} databases failed: ${failed.join(', ')}`);
    }
}

/** 설치된 패키지의 실행 파일(JS) 절대 경로. */
function resolvePackageBin(packageName: string): string {
    const manifestPath = require.resolve(`${packageName}/package.json`, {
        paths: [process.cwd(), __dirname],
    });
    const { bin, version } = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        bin: string | Record<string, string>;
        version?: string;
    };
    // Prisma 8 은 PrismaClient 와 `prisma generate` 가 없는 다른 ORM 이다.
    if (packageName === 'prisma' && parseInt(version ?? '', 10) >= 8) {
        throw new Error(
            `Prisma ${version} is not supported. Prisma 8 has no PrismaClient; install version 7: ` +
                'npm install -D prisma@7 && npm install @prisma/client@7',
        );
    }
    const entry = typeof bin === 'string' ? bin : bin[packageName];
    if (!entry) throw new Error(`Package '${packageName}' has no executable`);
    return path.resolve(path.dirname(manifestPath), entry);
}

/**
 * 패키지의 실행 파일을 셸 없이 실행한다. 인자는 배열 그대로 전달되므로 이름이나 경로에
 * 공백·따옴표·`&` 가 있어도 나뉘거나 명령으로 해석되지 않는다.
 * 출력과 입력은 터미널에 바로 연결한다(`stdin` 을 주면 그 내용을 입력으로 보낸다).
 */
function runPackageBin(
    packageName: string,
    args: string[],
    options: { stdin?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [resolvePackageBin(packageName), ...args], {
            stdio: [options.stdin === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'],
            env: { ...process.env, ...options.env },
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error(`${packageName} ${args[0]} exited with ${code ?? signal}`));
        });
        // 자식이 입력을 읽기 전에 끝나면 EPIPE 가 난다. 실패는 종료 코드로 판단한다.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(options.stdin);
    });
}

/**
 * `prisma db execute` 인자. SQL 은 인자가 아니라 표준 입력으로 보낸다(프로세스 목록에 보이지 않는다).
 * 스키마와 DB 주소는 `--config` 가 가리키는 임시 설정에 있다.
 */
export function buildExecuteArgs(options: { command?: string; file?: string }): {
    args: string[];
    stdin?: string;
} {
    if (options.command) return { args: ['db', 'execute', '--stdin'], stdin: options.command };
    if (options.file) return { args: ['db', 'execute', '--file', options.file] };
    throw new Error('Either --file or --command must be specified');
}

/**
 * Dangerous operations that require double confirmation
 * // deploy 는 배포용으로 체크하지 않음음
 */
const DANGEROUS_OPERATIONS = ['reset', 'pull', 'push', 'rollback'];

const FORCE_WAIT_OPERATIONS = ['deploy'];

/**
 * Generate a random 4-character alphanumeric code
 */
export function generateSecurityCode(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let result = '';
    for (let i = 0; i < 4; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
}

/**
 * Prompt user for security code confirmation
 */
export async function promptSecurityCode(
    operation: string,
    getInput?: (prompt: string) => Promise<string>,
): Promise<boolean> {
    let rl: any = null;
    let question: (prompt: string) => Promise<string>;

    if (getInput) {
        question = getInput;
    } else {
        rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        question = (prompt: string) =>
            new Promise((resolve) => {
                rl!.question(prompt, resolve);
                rl!.once('close', () => resolve('')); // 입력이 끝나면 답이 없는 것 → 취소
            });
    }

    try {
        console.log(
            `\n🚨 SECURITY WARNING: You are about to perform a DANGEROUS operation: "${operation}"`,
        );
        console.log('🔒 This operation requires double confirmation with security codes.');

        // First confirmation
        const code1 = generateSecurityCode();
        console.log(`\n🔑 First confirmation code: ${code1}`);
        const input1 = await question('   Please type the code exactly as shown: ');

        if (input1 !== code1) {
            console.log('❌ First confirmation failed. Operation cancelled.');
            return false;
        }

        console.log('✅ First confirmation successful.');

        // Second confirmation
        const code2 = generateSecurityCode();
        console.log(`\n🔑 Second confirmation code: ${code2}`);
        const input2 = await question('   Please type the code exactly as shown: ');

        if (input2 !== code2) {
            console.log('❌ Second confirmation failed. Operation cancelled.');
            return false;
        }

        console.log('✅ Both confirmations successful. Proceeding with operation...\n');
        return true;
    } finally {
        if (rl) rl.close();
    }
}

/**
 * Check if operation requires security confirmation
 */
export async function checkSecurityConfirmation(operation: string): Promise<boolean> {
    if (DANGEROUS_OPERATIONS.includes(operation)) {
        return await promptSecurityCode(operation);
    }
    return true;
}

/**
 * Load the same `.env` files, in the same precedence, as the server
 */
function loadEnvironmentConfig() {
    const { loaded } = loadEnvFiles();
    if (loaded.length > 0) {
        console.log(`🔧 Loaded environment files: ${loaded.join(', ')}`);
    } else {
        console.log('ℹ️ No .env file found — using OS environment variables (process.env).');
    }
    console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
}

// Define the program
const program = new Command();

// Setup basic program info
program
    .name('kusto db')
    .description('CLI tool for managing Prisma databases in express.js-kusto project')
    .version('1.0.0');

// 환경 설정은 실제 db 커맨드가 실행될 때만 로드한다(preAction 훅).
// 과거에는 모듈 top-level 에서 호출돼, 통합 CLI(kusto)나 테스트가 이 모듈을 import 하기만 해도
// DB env 로그/".env 없음" 오류가 새어나왔다. 훅은 서브커맨드(kusto db <...>)에도 전파된다.
program.hook('preAction', () => {
    loadEnvironmentConfig();
});

/**
 * Get all database directories from src/app/db
 */
export function getDatabaseDirs(): string[] {
    const dbPath = path.join(process.cwd(), 'src', 'app', 'db');

    if (!fs.existsSync(dbPath)) {
        console.error(`Database directory not found: ${dbPath}`);
        return [];
    }

    return fs
        .readdirSync(dbPath, { withFileTypes: true })
        .filter(
            (dirent) =>
                dirent.isDirectory() &&
                fs.existsSync(path.join(dbPath, dirent.name, 'schema.prisma')),
        )
        .map((dirent) => dirent.name);
}

/**
 * Get schema path for a database
 */
export function getSchemaPath(dbName: string): string {
    return path.join(process.cwd(), 'src', 'app', 'db', dbName, 'schema.prisma');
}

/**
 * Clean up generated schema.prisma files from client directories
 */
export function cleanupClientSchemaFiles(dbName: string): void {
    const clientSchemaPath = path.join(
        process.cwd(),
        'src',
        'app',
        'db',
        dbName,
        'client',
        'schema.prisma',
    );
    if (fs.existsSync(clientSchemaPath)) {
        fs.unlinkSync(clientSchemaPath);
        console.log(`🗑️  Removed redundant schema.prisma from ${dbName}/client/`);
    }
}

/**
 * Get migrations directory path for a database
 */
export function getMigrationsPath(dbName: string): string {
    return path.join(process.cwd(), 'src', 'app', 'db', dbName, 'migrations');
}

/**
 * Get all migration directories for a database
 */
export function getMigrationDirectories(dbName: string): string[] {
    const migrationsPath = getMigrationsPath(dbName);

    if (!fs.existsSync(migrationsPath)) {
        return [];
    }

    return fs
        .readdirSync(migrationsPath, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory() && dirent.name !== 'migration_lock.toml')
        .map((dirent) => dirent.name)
        .sort(); // Sort chronologically
}

/**
 * Get migration info from directory name
 */
export function parseMigrationName(migrationDir: string): { timestamp: string; name: string } {
    const parts = migrationDir.split('_');
    const timestamp = parts[0] ?? ''; // split 은 항상 요소 하나 이상 — ?? 는 타입 좁히기용
    const name = parts.slice(1).join('_');
    return { timestamp, name };
}

/**
 * Display available migrations for rollback
 */
export function displayMigrations(dbName: string): void {
    const migrations = getMigrationDirectories(dbName);

    if (migrations.length === 0) {
        console.log(`📭 No migrations found for database: ${dbName}`);
        return;
    }

    console.log(`\n📋 Available migrations for database: ${dbName}`);
    console.log('─'.repeat(80));

    migrations.forEach((migration, index) => {
        const { timestamp, name } = parseMigrationName(migration);
        const date = new Date(
            parseInt(timestamp.substring(0, 4)),
            parseInt(timestamp.substring(4, 6)) - 1,
            parseInt(timestamp.substring(6, 8)),
            parseInt(timestamp.substring(8, 10)),
            parseInt(timestamp.substring(10, 12)),
            parseInt(timestamp.substring(12, 14)),
        );

        console.log(`${(index + 1).toString().padStart(2, ' ')}. ${migration}`);
        console.log(`    📅 ${date.toLocaleString()}`);
        console.log(`    📝 ${name}`);
        console.log('');
    });

    console.log('💡 사용법:');
    console.log(`   - 번호로 지정:    kusto db rollback -d ${dbName} -t 1`);
    console.log(`   - 이름으로 지정:   kusto db rollback -d ${dbName} -t "migration_name"`);
    console.log(`   - 미리보기:       kusto db rollback -d ${dbName} -t 1 --preview`);
    console.log(`   - 자세한 도움말:   kusto db help -c rollback\n`);
}

/**
 * 이름이 가리키는 마이그레이션. 정확히 같은 이름(타임스탬프는 없어도 됨)이 부분 일치보다 먼저다.
 */
export function matchMigration(migrations: string[], target: string): string[] {
    const exact = migrations.filter((m) => m === target || parseMigrationName(m).name === target);
    return exact.length > 0 ? exact : migrations.filter((m) => m.includes(target));
}

/**
 * Validate migration target for rollback
 */
export function validateMigrationTarget(dbName: string, target: string): string | null {
    const migrations = getMigrationDirectories(dbName);

    if (migrations.length === 0) {
        console.error(`❌ No migrations found for database: ${dbName}`);
        return null;
    }

    // Check if target is a number (index)
    if (/^\d+$/.test(target)) {
        const index = parseInt(target) - 1;
        if (index >= 0 && index < migrations.length) {
            return migrations[index] ?? null; // 범위 검사 통과 — ?? 는 타입 좁히기용
        } else {
            console.error(
                `❌ Invalid migration index: ${target}. Valid range: 1-${migrations.length}`,
            );
            return null;
        }
    }

    // Check if target is a migration name
    const matches = matchMigration(migrations, target);
    if (matches.length > 1) {
        console.error(`❌ '${target}' matches ${matches.length} migrations. Use the full name:`);
        matches.forEach((migration) => console.error(`   - ${migration}`));
        return null;
    }
    if (matches[0]) return matches[0];
    console.error(`❌ Migration not found: ${target}`);
    console.log('\n💡 사용 가능한 형식:');
    console.log('   - Migration index (e.g., 1, 2, 3)');
    console.log('   - Full migration name');
    console.log('   - Partial migration name');
    console.log('\n📋 사용 가능한 마이그레이션:');
    migrations.forEach((migration, index) => {
        console.log(`   ${index + 1}. ${migration}`);
    });
    console.log('\n📚 자세한 도움말: kusto db help -c rollback');

    return null;
}

/**
 * Create rollback migration file
 */
async function createRollbackMigration(
    dbName: string,
    targetMigration: string,
    rollbackName: string,
): Promise<void> {
    const migrationsPath = getMigrationsPath(dbName);
    const targetMigrationPath = path.join(migrationsPath, targetMigration, 'migration.sql');

    if (!fs.existsSync(targetMigrationPath)) {
        throw new Error(`Migration SQL file not found: ${targetMigrationPath}`);
    }

    // Read the target migration SQL
    const migrationSQL = fs.readFileSync(targetMigrationPath, 'utf8');

    // Generate reverse SQL (basic implementation)
    const rollbackSQL = generateRollbackSQL(migrationSQL);
    const notReversed = rollbackSQL.split('\n').filter((line) => line.startsWith(NOT_REVERSED));

    // Create new rollback migration
    const timestamp = new Date()
        .toISOString()
        .replace(/[-:T.]/g, '')
        .substring(0, 14);
    const rollbackMigrationName = `${timestamp}_rollback_${rollbackName}`;
    const rollbackMigrationPath = path.join(migrationsPath, rollbackMigrationName);

    // Create migration directory
    fs.mkdirSync(rollbackMigrationPath, { recursive: true });

    // Write rollback SQL file
    const rollbackSQLPath = path.join(rollbackMigrationPath, 'migration.sql');
    fs.writeFileSync(rollbackSQLPath, rollbackSQL);

    console.log(`✅ Created rollback migration: ${rollbackMigrationName}`);
    console.log(`📁 Path: ${rollbackSQLPath}`);
    console.log(`⚠️  Please review the generated SQL before applying!`);
    if (notReversed.length > 0) {
        console.warn(`⚠️  ${notReversed.length} statement(s) could not be reversed automatically:`);
        notReversed.forEach((line) => console.warn(`   ${line.slice(NOT_REVERSED.length)}`));
    }
}

const NOT_REVERSED = '-- NOT REVERSED: ';

/** `separator` 로 나누되 문자열·따옴표 이름·괄호·달러 인용·주석 안의 것은 무시한다. 주석은 버린다. */
function splitSQL(sql: string, separator: ';' | ','): string[] {
    const token =
        /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|(\$\w*\$)[\s\S]*?\1|[\s\S]/g;
    const parts: string[] = [];
    let current = '';
    let depth = 0;
    for (const [text] of sql.matchAll(token)) {
        if (text.startsWith('--') || text.startsWith('/*')) continue;
        if (text === '(') depth++;
        else if (text === ')') depth--;
        if (text === separator && depth === 0) {
            parts.push(current);
            current = '';
        } else {
            current += text;
        }
    }
    parts.push(current);
    return parts.map((part) => part.trim()).filter((part) => part !== '');
}

// 따옴표를 포함한 이름 그대로. PostgreSQL 은 따옴표가 없으면 소문자로 바꿔 다른 테이블을 찾는다.
const IDENTIFIER = '(?:"(?:[^"]|"")+"|`[^`]+`|\\[[^\\]]+\\]|\\w+)';
const QUALIFIED_NAME = `${IDENTIFIER}(?:\\.${IDENTIFIER})*`;
const CREATE_TABLE = new RegExp(
    `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QUALIFIED_NAME})`,
    'i',
);
const CREATE_TYPE = new RegExp(`^CREATE\\s+TYPE\\s+(${QUALIFIED_NAME})`, 'i');
const CREATE_INDEX = new RegExp(
    `^CREATE\\s+(?:UNIQUE\\s+|FULLTEXT\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?` +
        `(${IDENTIFIER})\\s+ON\\s+(${QUALIFIED_NAME})`,
    'i',
);
const ALTER_TABLE = new RegExp(`^ALTER\\s+TABLE\\s+(${QUALIFIED_NAME})\\s+([\\s\\S]+)$`, 'i');
const ADD_CONSTRAINT = new RegExp(`^ADD\\s+CONSTRAINT\\s+(${IDENTIFIER})`, 'i');
const ADD_COLUMN = new RegExp(
    `^ADD\\s+(?!(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|INDEX|KEY)\\b)` +
        `(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENTIFIER})`,
    'i',
);

/** 문장 하나를 되돌리는 SQL. 되돌릴 수 없으면 null. */
function reverseStatement(statement: string): string | null {
    const table = CREATE_TABLE.exec(statement)?.[1];
    if (table) return `DROP TABLE ${table};`;

    const type = CREATE_TYPE.exec(statement)?.[1];
    if (type) return `DROP TYPE ${type};`;

    const [, index, indexedTable] = CREATE_INDEX.exec(statement) ?? [];
    if (index && indexedTable) {
        if (index.startsWith('`')) return `DROP INDEX ${index} ON ${indexedTable};`; // MySQL
        // 인덱스는 테이블과 같은 스키마에 있다.
        const schema = new RegExp(`^(${IDENTIFIER}\\.)${IDENTIFIER}$`).exec(indexedTable)?.[1];
        return `DROP INDEX ${schema ?? ''}${index};`;
    }

    const [, alteredTable, actions] = ALTER_TABLE.exec(statement) ?? [];
    if (!alteredTable || !actions) return null;
    const reversed: string[] = [];
    for (const action of splitSQL(actions, ',')) {
        const constraint = ADD_CONSTRAINT.exec(action)?.[1];
        const column = ADD_COLUMN.exec(action)?.[1];
        if (constraint) reversed.unshift(`DROP CONSTRAINT ${constraint}`);
        else if (column) reversed.unshift(`DROP COLUMN ${column}`);
        else return null;
    }
    return reversed.map((action) => `ALTER TABLE ${alteredTable} ${action};`).join('\n');
}

/**
 * 마이그레이션 SQL 을 되돌리는 SQL 을 만든다. 나중 문장부터 되돌리고(외래 키 → 테이블),
 * 되돌리지 못한 문장은 `-- NOT REVERSED:` 로 남긴다. `IF EXISTS` 는 쓰지 않는다 —
 * 대상을 찾지 못하면 조용히 넘어가지 않고 실패해야 한다.
 */
export function generateRollbackSQL(forwardSQL: string): string {
    const reversed: string[] = [];
    const notReversed: string[] = [];
    for (const statement of splitSQL(forwardSQL, ';').reverse()) {
        const sql = reverseStatement(statement);
        if (sql === null) notReversed.push(NOT_REVERSED + statement.replace(/\s+/g, ' '));
        else reversed.push(sql);
    }
    return [
        '-- Auto-generated rollback migration. Review before applying: dropped data is not restored.',
        ...notReversed,
        '',
        ...reversed,
        '',
    ].join('\n');
}

/**
 * Get database URL environment variable name for a database
 * Follows the same convention as PrismaManager.getDatabaseUrl()
 * Convention: folderName -> FOLDER_NAME__KUSTO_RDB_URL (e.g., default -> DEFAULT__KUSTO_RDB_URL, myDatabase -> MY_DATABASE__KUSTO_RDB_URL)
 */
export function getDatabaseEnvVarName(dbName: string): string {
    // 단일 출처(@lib/dbNaming)에 위임 — 변환 규칙 중복 제거.
    return folderNameToEnvVarName(dbName);
}

/**
 * Resolve the database URL exactly as the server does (`resolveDatabaseUrl` is the shared source).
 */
function resolveUrl(dbName: string): ReturnType<typeof resolveDatabaseUrl> {
    const schemaPath = getSchemaPath(dbName);
    const schema = fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath, 'utf8') : '';
    return resolveDatabaseUrl(schema, dbName);
}

export function getDatabaseUrl(dbName: string): string | undefined {
    return resolveUrl(dbName).url;
}

function requireDatabaseUrl(dbName: string): string {
    const { url, envVarName, origin } = resolveUrl(dbName);
    if (!url) {
        throw new Error(`Database URL not found. Please set ${envVarName} environment variable.`);
    }
    if (origin === 'commented-url') {
        console.warn(
            `⚠️  ${dbName}: using ${envVarName} from a commented-out url in schema.prisma. ` +
                `Set ${getDatabaseEnvVarName(dbName)} instead.`,
        );
    }
    return url;
}

/**
 * Whether a Prisma CLI command needs a live database URL (and thus a temp
 * prisma.config.ts injecting it).
 *
 * Schema-only commands — `generate` / `format` / `validate` — operate on the
 * schema and never connect to the database, so they run WITHOUT a URL. This is
 * the single source of truth for that decision: it lets `kusto db generate`
 * (and hence `npm run build`) succeed at build time in Docker/CI where no DB
 * URL is set yet. Connecting commands (`migrate`, `db push/pull`, ...) require it.
 */
export function commandNeedsDatabaseUrl(command: string): boolean {
    return (
        !command.startsWith('generate') &&
        !command.startsWith('format') &&
        !command.startsWith('validate')
    );
}

/**
 * Create a temporary prisma.config.ts for a specific database
 * Prisma 7 reads the schema, migrations folder and connection URL from a config file.
 * The URL itself is passed through `CLI_DATABASE_URL_ENV`, never written to disk.
 */
export function createTempPrismaConfig(dbName: string): string {
    const configContent = `export default {
  schema: ${JSON.stringify(getSchemaPath(dbName))},
  migrations: { path: ${JSON.stringify(getMigrationsPath(dbName))} },
  datasource: { url: process.env.${CLI_DATABASE_URL_ENV} },
}
`;

    const tempConfigPath = path.join(process.cwd(), `prisma.config.${dbName}.ts`);
    fs.writeFileSync(tempConfigPath, configContent, 'utf-8');
    return tempConfigPath;
}

/**
 * Remove temporary prisma config file
 */
export function removeTempPrismaConfig(configPath: string): void {
    try {
        if (fs.existsSync(configPath)) {
            fs.unlinkSync(configPath);
        }
    } catch (_error) {
        console.warn(`⚠️ Failed to remove temp config: ${configPath}`);
    }
}

/**
 * Run a Prisma command for one database. Rejects when Prisma fails.
 *
 * Commands that connect get a temporary config (schema + migrations + URL), so they need no
 * `--schema` — `studio`, `db execute` and `migrate diff` do not accept one. Schema-only commands
 * (`generate`/`validate`) run without a config, so no DB URL has to exist at build time.
 */
async function executePrismaCommand(dbName: string, args: string[], stdin?: string): Promise<void> {
    const schemaPath = getSchemaPath(dbName);
    if (!fs.existsSync(schemaPath)) {
        throw new Error(`Schema file not found: ${schemaPath}`);
    }

    console.log(`[${dbName}] prisma ${args.join(' ')}`);
    if (!commandNeedsDatabaseUrl(args.join(' '))) {
        await runPackageBin('prisma', [...args, '--schema', schemaPath]);
        return;
    }

    const databaseUrl = requireDatabaseUrl(dbName);
    const tempConfigPath = createTempPrismaConfig(dbName);
    try {
        await runPackageBin('prisma', [...args, '--config', tempConfigPath], {
            ...(stdin === undefined ? {} : { stdin }),
            env: { [CLI_DATABASE_URL_ENV]: databaseUrl },
        });
    } finally {
        removeTempPrismaConfig(tempConfigPath);
    }
}

// Studio command - Open Prisma Studio
program
    .command('studio')
    .description('Open Prisma Studio for database management')
    .requiredOption('-d, --db <database>', 'Database to open in Prisma Studio')
    .action(async (options) => {
        console.log(`🖥️  Opening Prisma Studio for database: ${options.db}`);
        await forEachDatabase([options.db], 'Prisma Studio failed', (db) =>
            executePrismaCommand(db, ['studio']),
        );
    });

// List command - Shows all available databases
program
    .command('list')
    .description('List all available databases')
    .action(() => {
        const dbs = getDatabaseDirs();
        if (dbs.length === 0) {
            console.log('No databases found in src/app/db');
            return;
        }

        console.log('Available databases:');
        dbs.forEach((db) => console.log(` - ${db}`));
    });

// Generate command - Generates Prisma client
program
    .command('generate')
    .description('Generate Prisma client for one or all databases')
    .option('-d, --db <database>', 'Specific database to generate client for')
    .option('-a, --all', 'Generate for all databases (default)')
    .action(async (options) => {
        const dbs = options.db ? [options.db] : getDatabaseDirs();

        if (dbs.length === 0) {
            console.log('No databases found to generate');
            return;
        }

        console.log(
            `Generating Prisma client for ${options.db ? `database: ${options.db}` : 'all databases'}`,
        );
        await forEachDatabase(dbs, 'Client generation failed', async (db) => {
            await executePrismaCommand(db, ['generate']);
            // Clean up redundant schema.prisma file from client directory
            cleanupClientSchemaFiles(db);
            console.log(`✅ Generated client for ${db}`);
        });
    });

// Migrate command - Handles Prisma migrations
program
    .command('migrate')
    .description('Manage Prisma migrations')
    .option('-d, --db <database>', 'Specific database to run migration for')
    .option('-a, --all', 'Run migration for all databases')
    .option('-n, --name <name>', 'Name for the migration (required for dev)')
    .requiredOption(
        '-t, --type <type>',
        'Migration type: dev, deploy, reset, status, diff, resolve, push',
    )
    .option('--create-only', 'Create migration file without applying (for dev)')
    .option('--from-empty', 'Diff source: an empty database')
    .option('--from-schema <file>', 'Diff source: a schema file', filePath)
    .option('--from-config-datasource', 'Diff source: the configured database')
    .option(
        '--to-schema <file>',
        "Diff target: a schema file (default: the database's schema)",
        filePath,
    )
    .option('--to-config-datasource', 'Diff target: the configured database')
    .option('--script', 'Output executable script instead of a summary (for diff)')
    .option('--applied <migration>', 'Mark a migration as applied (for resolve)')
    .option('--rolled-back <migration>', 'Mark a migration as rolled back (for resolve)')
    .option('--accept-data-loss', 'Accept data loss during push operation')
    .option('--force-reset', 'Force reset the database before push')
    .action(async (options) => {
        if (
            !['dev', 'deploy', 'reset', 'status', 'diff', 'resolve', 'push'].includes(options.type)
        ) {
            fail(
                'Invalid migration type. Must be one of: dev, deploy, reset, status, diff, resolve, push',
            );
            return;
        }

        const dbs = options.db ? [options.db] : options.all ? getDatabaseDirs() : [];

        if (dbs.length === 0) {
            fail('Please specify a database with --db or use --all flag');
            return;
        } // Special handling for dangerous operations
        if (DANGEROUS_OPERATIONS.includes(options.type)) {
            const confirmed = await checkSecurityConfirmation(options.type);
            if (!confirmed) {
                fail('🚫 Operation cancelled.');
                return;
            }
        }

        // Special handling for force wait operations (like deploy)
        if (FORCE_WAIT_OPERATIONS.includes(options.type)) {
            await checkForceWait(options.type);
        }

        // Special handling for reset command
        if (options.type === 'reset') {
            console.log(`⚠️  WARNING: This will reset the database and delete ALL data!`);
            console.log(
                `🔄 Resetting database for ${options.db ? `database: ${options.db}` : 'all databases'}`,
            );

            await forEachDatabase(dbs, 'Database reset failed', async (db) => {
                await executePrismaCommand(db, ['migrate', 'reset', '--force']);
                cleanupClientSchemaFiles(db);
                console.log(`✅ Database reset completed for ${db}`);
                console.log(`   📁 All migrations have been reapplied`);
            });
            return;
        }

        // Validation for dev migrations
        if (options.type === 'dev' && !options.name) {
            fail('Migration name is required for dev migrations. Use --name flag');
            return;
        }

        let buildArgs: (db: string) => string[];
        try {
            buildArgs = buildMigrateArgs(options);
        } catch (error) {
            fail(`❌ ${errorMessage(error)}`);
            return;
        }

        console.log(
            `🔄 Running migration '${options.type}' for ${options.db ? `database: ${options.db}` : 'all databases'}`,
        );
        await forEachDatabase(dbs, 'Migration failed', async (db) => {
            await executePrismaCommand(db, buildArgs(db));
            console.log(`✅ Migration '${options.type}' completed for ${db}`);

            if (options.type === 'dev' && options.createOnly) {
                console.log(`   📝 Migration file created but not applied. Review and apply with:`);
                console.log(`      kusto db migrate -d ${db} -t dev -n "continue_${options.name}"`);
            } else if (options.type === 'dev' || options.type === 'push') {
                console.log(`   🔄 Regenerate the client: kusto db generate -d ${db}`);
            }
        });
    });

/**
 * `migrate -t <type>` 의 Prisma 인자. diff 의 기본 대상은 그 DB 의 schema.prisma 다.
 * 옵션 조합이 잘못되면 던진다.
 */
function buildMigrateArgs(options: {
    type: string;
    name?: string;
    createOnly?: boolean;
    fromEmpty?: boolean;
    fromSchema?: string;
    fromConfigDatasource?: boolean;
    toSchema?: string;
    toConfigDatasource?: boolean;
    script?: boolean;
    applied?: string;
    rolledBack?: string;
    acceptDataLoss?: boolean;
    forceReset?: boolean;
}): (db: string) => string[] {
    switch (options.type) {
        case 'dev': {
            const args = ['migrate', 'dev', '--name', options.name ?? ''];
            if (options.createOnly) args.push('--create-only');
            return () => args;
        }
        case 'push':
            return () => buildPushArgs(options);
        case 'resolve': {
            if (!options.applied === !options.rolledBack) {
                throw new Error('For resolve, use one of: --applied, --rolled-back');
            }
            const args = options.applied
                ? ['--applied', options.applied]
                : ['--rolled-back', options.rolledBack ?? ''];
            return () => ['migrate', 'resolve', ...args];
        }
        case 'diff': {
            const from = [
                ...(options.fromEmpty ? [['--from-empty']] : []),
                ...(options.fromSchema ? [['--from-schema', options.fromSchema]] : []),
                ...(options.fromConfigDatasource ? [['--from-config-datasource']] : []),
            ];
            if (from.length !== 1) {
                throw new Error(
                    'For diff, use one of: --from-empty, --from-schema, --from-config-datasource',
                );
            }
            if (options.toSchema && options.toConfigDatasource) {
                throw new Error('For diff, use only one of: --to-schema, --to-config-datasource');
            }
            return (db) => [
                'migrate',
                'diff',
                ...from.flat(),
                ...(options.toConfigDatasource
                    ? ['--to-config-datasource']
                    : ['--to-schema', options.toSchema ?? getSchemaPath(db)]),
                ...(options.script ? ['--script'] : []),
            ];
        }
        default:
            return () => ['migrate', options.type];
    }
}

function buildPushArgs(options: { acceptDataLoss?: boolean; forceReset?: boolean }): string[] {
    const args = ['db', 'push'];
    if (options.acceptDataLoss) args.push('--accept-data-loss');
    if (options.forceReset) args.push('--force-reset');
    return args;
}

// Rollback command - Rollback database migrations (DANGEROUS)
program
    .command('rollback')
    .description('Rollback database migrations (DANGEROUS - can cause data loss)')
    .requiredOption('-d, --db <database>', 'Specific database to rollback')
    .option('-t, --target <target>', 'Target migration (number, name, or partial name)')
    .option('-l, --list', 'List available migrations for rollback')
    .option('-m, --method <method>', 'Rollback method: manual, down, point-in-time', 'manual')
    .option('-n, --name <name>', 'Name for the reverse migration (down method)')
    .option('--preview', 'Preview rollback actions without executing')
    .action(async (options) => {
        const dbName = options.db;
        const schemaPath = getSchemaPath(dbName);

        if (!fs.existsSync(schemaPath)) {
            fail(`❌ Schema file not found: ${schemaPath}`);
            return;
        }

        // List migrations if requested - no security confirmation needed for read-only operation
        if (options.list) {
            displayMigrations(dbName);
            return;
        }

        // Validate method
        const validMethods = ['manual', 'down', 'point-in-time'];
        if (!validMethods.includes(options.method)) {
            fail(`❌ Invalid rollback method: ${options.method}`);
            console.error(`   Valid methods: ${validMethods.join(', ')}`);
            return;
        } // Target is required for actual rollback
        if (!options.target) {
            fail('❌ Target migration is required for rollback.');
            console.log('\n💡 사용법:');
            console.log(
                '   1. 먼저 마이그레이션 목록 확인: kusto db rollback -d ' + dbName + ' --list',
            );
            console.log('   2. 롤백할 대상 지정: kusto db rollback -d ' + dbName + ' -t <target>');
            console.log('\n📚 자세한 도움말: kusto db help -c rollback\n');
            displayMigrations(dbName);
            return;
        }

        console.log(`\n🔄 Starting rollback for database: ${dbName}`);
        console.log(`📋 Method: ${options.method}`);
        console.log(`🎯 Target: ${options.target}`);

        try {
            switch (options.method) {
                case 'manual':
                    await performManualRollback(dbName, options.target, options.preview);
                    break;
                case 'down':
                    await performDownRollback(
                        dbName,
                        options.target,
                        options.name,
                        options.preview,
                    );
                    break;
                case 'point-in-time':
                    await performPointInTimeRollback(dbName, options.target, options.preview);
                    break;
            }
        } catch (error: any) {
            fail(`❌ Rollback failed: ${errorMessage(error)}`);
        }
    });

/** 무엇이 지워지는지 보여 준 뒤에 묻는다. 미리보기는 아무것도 바꾸지 않으므로 묻지 않는다. */
async function confirmRollback(): Promise<void> {
    if (!(await checkSecurityConfirmation('rollback'))) throw new Error('Operation cancelled.');
}

/**
 * 마이그레이션 폴더를 빼고 DB 를 리셋한다. 되돌릴 수 없는 일(`migrate reset`) 전에 DB 에 연결되는지
 * 먼저 확인하고, 실패하면 폴더를 제자리에 돌려놓는다. 뺀 폴더는 `migrations/` 밖에 보관한다 —
 * 안에 두면 Prisma 가 migration.sql 없는 마이그레이션으로 읽어 이후 명령이 모두 실패한다.
 */
async function resetWithoutMigrations(dbName: string, removed: string[]): Promise<string> {
    await executePrismaCommand(dbName, ['db', 'execute', '--stdin'], 'SELECT 1;');

    const migrationsPath = getMigrationsPath(dbName);
    const backupPath = path.join(
        path.dirname(migrationsPath),
        'migrations-backup',
        new Date().toISOString().replace(/[:.]/g, '-'),
    );
    const moved: string[] = [];
    try {
        fs.mkdirSync(backupPath, { recursive: true });
        for (const migration of removed) {
            fs.renameSync(path.join(migrationsPath, migration), path.join(backupPath, migration));
            moved.push(migration);
        }
        console.log(`\n🔄 Resetting database...`);
        await executePrismaCommand(dbName, ['migrate', 'reset', '--force']);
    } catch (error) {
        for (const migration of moved) {
            fs.renameSync(path.join(backupPath, migration), path.join(migrationsPath, migration));
        }
        fs.rmSync(backupPath, { recursive: true, force: true });
        console.error('↩️  Migration files were put back.');
        throw error;
    }
    cleanupClientSchemaFiles(dbName);
    return backupPath;
}

/**
 * Method 1: Manual Rollback - Remove the target and later migrations, then reset
 */
async function performManualRollback(
    dbName: string,
    target: string,
    preview?: boolean,
): Promise<void> {
    console.log(`\n🔧 Method 1: Manual Rollback`);
    console.log(`   Removes the target and later migrations, then resets the database`);

    const targetMigration = validateMigrationTarget(dbName, target);
    if (!targetMigration) throw new Error(`No such migration: ${target}`);

    const migrations = getMigrationDirectories(dbName);
    const targetIndex = migrations.indexOf(targetMigration);
    const migrationsToDelete = migrations.slice(targetIndex);

    console.log(`\n📋 Migrations to be removed:`);
    migrationsToDelete.forEach((migration, index) => {
        const { timestamp: _timestamp, name } = parseMigrationName(migration);
        console.log(`   ${targetIndex + index + 1}. ${migration}`);
        console.log(`      📝 ${name}`);
    });

    if (preview) {
        console.log(`\n👁️  Preview mode - no changes will be made`);
        console.log(`   1. Move ${migrationsToDelete.length} migration(s) to migrations-backup/`);
        console.log(`   2. Run 'migrate reset --force'`);
        return;
    }

    console.log(
        `\n⚠️  WARNING: This will remove ${migrationsToDelete.length} migration(s) and reset the database!`,
    );

    await confirmRollback();
    const backupPath = await resetWithoutMigrations(dbName, migrationsToDelete);

    console.log(`\n✅ Manual rollback completed for ${dbName}`);
    console.log(`   💾 ${migrationsToDelete.length} migration(s) moved to: ${backupPath}`);
    console.log(`   🔄 Database reset and remaining migrations reapplied`);
}

/**
 * Method 2: Down Migration - Create reverse migration
 */
async function performDownRollback(
    dbName: string,
    target: string,
    name?: string,
    preview?: boolean,
): Promise<void> {
    console.log(`\n⬇️  Method 2: Down Migration`);
    console.log(`   Creates a reverse migration to undo changes`);

    const targetMigration = validateMigrationTarget(dbName, target);
    if (!targetMigration) throw new Error(`No such migration: ${target}`);

    const rollbackName = name ?? `undo_${parseMigrationName(targetMigration).name}`;

    if (preview) {
        console.log(`\n👁️  Preview mode - no changes will be made`);
        console.log(`   1. Analyze migration: ${targetMigration}`);
        console.log(`   2. Generate reverse SQL`);
        console.log(`   3. Create rollback migration: rollback_${rollbackName}`);
        return;
    }

    await confirmRollback();
    console.log(`\n📝 Creating reverse migration for: ${targetMigration}`);

    // Create rollback migration
    await createRollbackMigration(dbName, targetMigration, rollbackName);

    console.log(`\n⚠️  IMPORTANT: Please review the generated rollback SQL!`);
    console.log(`   The auto-generated SQL may need manual adjustments.`);
    console.log(`\n🚀 To apply: undo the same change in schema.prisma, then run`);
    console.log(`   kusto db migrate -d ${dbName} -t deploy`);

    console.log(`\n✅ Down migration created for ${dbName}`);
    console.log(`   📝 Review the SQL file before applying`);
    console.log(`   🔄 Apply manually when ready`);
}

/**
 * Method 3: Point-in-time Rollback - Reset to specific migration
 */
async function performPointInTimeRollback(
    dbName: string,
    target: string,
    preview?: boolean,
): Promise<void> {
    console.log(`\n⏰ Method 3: Point-in-time Rollback`);
    console.log(`   Resets database and applies migrations up to target`);

    const targetMigration = validateMigrationTarget(dbName, target);
    if (!targetMigration) throw new Error(`No such migration: ${target}`);

    const migrations = getMigrationDirectories(dbName);
    const targetIndex = migrations.indexOf(targetMigration);
    const migrationsToApply = migrations.slice(0, targetIndex + 1);

    console.log(
        `\n📋 Migrations to be applied (${migrationsToApply.length} of ${migrations.length}):`,
    );
    migrationsToApply.forEach((migration, index) => {
        const { timestamp: _timestamp, name } = parseMigrationName(migration);
        console.log(`   ${index + 1}. ${migration}`);
        console.log(`      📝 ${name}`);
    });

    if (preview) {
        console.log(`\n👁️  Preview mode - no changes will be made`);
        console.log(`   1. Reset database completely`);
        console.log(`   2. Apply ${migrationsToApply.length} migration(s) up to target`);
        return;
    }

    console.log(
        `\n⚠️  WARNING: This will reset the database and apply only ${migrationsToApply.length} migrations!`,
    );

    const later = migrations.slice(targetIndex + 1);
    await confirmRollback();
    const backupPath = await resetWithoutMigrations(dbName, later);

    console.log(`\n✅ Point-in-time rollback completed for ${dbName}`);
    console.log(`   🎯 Database state restored to: ${targetMigration}`);
    if (later.length > 0) {
        console.log(`   💾 ${later.length} later migration(s) moved to: ${backupPath}`);
        console.log(`   💡 To restore them, move the folders back to migrations/`);
    }
}

// DB Pull command - Pull schema from database (DANGEROUS - overwrites schema)
program
    .command('pull')
    .description(
        'Pull schema from database to update Prisma schema (DANGEROUS - overwrites current schema)',
    )
    .option('-d, --db <database>', 'Specific database to pull schema from')
    .option('-a, --all', 'Pull schema for all databases')
    .option('--force', 'Force pull even if schema changes would be lost')
    .option('--print', 'Print the schema instead of writing to file')
    .action(async (options) => {
        // Security confirmation required
        const confirmed = await checkSecurityConfirmation('pull');
        if (!confirmed) {
            fail('🚫 Operation cancelled.');
            return;
        }

        const dbs = options.db ? [options.db] : options.all ? getDatabaseDirs() : [];

        if (dbs.length === 0) {
            fail('Please specify a database with --db or use --all flag');
            return;
        }

        console.log(`⚠️  WARNING: This will overwrite your current Prisma schema!`);
        console.log(
            `📥 Pulling schema from database for ${options.db ? `database: ${options.db}` : 'all databases'}`,
        );

        const args = ['db', 'pull'];
        if (options.force) args.push('--force');
        if (options.print) args.push('--print');
        await forEachDatabase(dbs, 'Schema pull failed', async (db) => {
            await executePrismaCommand(db, args);
            console.log(`✅ Schema pull completed for ${db}`);
            if (options.print) return;
            console.log(`   📝 Prisma schema has been updated`);
            console.log(`   🔄 Regenerate the client: kusto db generate -d ${db}`);
        });
    });

// DB Push command - Push schema changes to database (DANGEROUS)
program
    .command('push')
    .description('Push Prisma schema changes to database (DANGEROUS - can cause data loss)')
    .option('-d, --db <database>', 'Specific database to push schema to')
    .option('-a, --all', 'Push schema for all databases')
    .option('--accept-data-loss', 'Accept data loss during push')
    .option('--force-reset', 'Force reset the database before push')
    .action(async (options) => {
        // Security confirmation required
        const confirmed = await checkSecurityConfirmation('push');
        if (!confirmed) {
            fail('🚫 Operation cancelled.');
            return;
        }

        const dbs = options.db ? [options.db] : options.all ? getDatabaseDirs() : [];

        if (dbs.length === 0) {
            fail('Please specify a database with --db or use --all flag');
            return;
        }

        console.log(`⚠️  WARNING: This may cause data loss in your database!`);
        console.log(
            `📤 Pushing schema to database for ${options.db ? `database: ${options.db}` : 'all databases'}`,
        );

        await forEachDatabase(dbs, 'Schema push failed', async (db) => {
            await executePrismaCommand(db, buildPushArgs(options));
            console.log(`✅ Schema push completed for ${db}`);
            console.log(`   🔄 Regenerate the client: kusto db generate -d ${db}`);
        });
    });

/**
 * Get seed file path for a database
 */
function getSeedFilePath(dbName: string): string {
    return path.join(process.cwd(), 'src', 'app', 'db', dbName, 'seed.ts');
}

/**
 * Execute TypeScript seed file directly using ts-node
 */
async function executeSeedFile(dbName: string): Promise<void> {
    const seedPath = getSeedFilePath(dbName);

    if (!fs.existsSync(seedPath)) {
        throw new Error(`Seed file not found: ${seedPath}`);
    }

    console.log(`📄 Executing seed file: ${seedPath}`);

    // seed 가 쓰는 타입이 없거나 오래됐을 수 있다.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./ensureGenerated');
    // --files: seed 가 쓰는 저장소·DB 타입은 tsconfig 의 파일 목록(.kusto/generated)에서 온다.
    await runPackageBin('ts-node', ['--files', seedPath]);
}

// DB Seed command - Run database seeding scripts
program
    .command('seed')
    .description('Run database seeding scripts (src/app/db/<database>/seed.ts)')
    .option('-d, --db <database>', 'Specific database to seed')
    .option('-a, --all', 'Seed all databases')
    .action(async (options) => {
        const dbs = options.db ? [options.db] : options.all ? getDatabaseDirs() : [];

        if (dbs.length === 0) {
            fail('Please specify a database with --db or use --all flag');
            return;
        }

        console.log(
            `🌱 Running database seed for ${options.db ? `database: ${options.db}` : 'all databases'}`,
        );
        await forEachDatabase(dbs, 'Database seeding failed', async (db) => {
            await executeSeedFile(db);
            console.log(`✅ Database seeding completed for ${db}`);
        });
    });

// DB Execute command - Execute raw SQL commands
program
    .command('execute')
    .description('Execute raw SQL commands against database')
    .option('-d, --db <database>', 'Specific database to execute against')
    .option('-f, --file <file>', 'SQL file to execute', filePath)
    .option('-c, --command <command>', 'SQL command to execute')
    .action(async (options) => {
        if (!options.db) {
            fail('Database must be specified with --db flag');
            return;
        }

        if (!options.file && !options.command) {
            fail('Either --file or --command must be specified');
            return;
        }

        console.log(`🗃️  Executing SQL against database: ${options.db}`);
        await forEachDatabase([options.db], 'SQL execution failed', async (db) => {
            const { args, stdin } = buildExecuteArgs(options);
            await executePrismaCommand(db, args, stdin);
            console.log(`✅ SQL execution completed for ${db}`);
        });
    });

// Validate command - Validate Prisma schema
program
    .command('validate')
    .description('Validate Prisma schema files')
    .option('-d, --db <database>', 'Specific database to validate')
    .option('-a, --all', 'Validate all databases (default)')
    .action(async (options) => {
        const dbs = options.db ? [options.db] : getDatabaseDirs();

        if (dbs.length === 0) {
            console.log('No databases found to validate');
            return;
        }

        console.log(
            `🔍 Validating Prisma schema for ${options.db ? `database: ${options.db}` : 'all databases'}`,
        );

        await forEachDatabase(dbs, 'Schema validation failed', async (db) => {
            await executePrismaCommand(db, ['validate']);
            console.log(`✅ Schema validation passed for ${db}`);
        });
    });

// Version command - Show Prisma version
program
    .command('version')
    .description('Show Prisma CLI version information')
    .action(async () => {
        try {
            console.log('📦 Prisma Version Information:');
            await runPackageBin('prisma', ['version']);
        } catch (error) {
            fail(`❌ Failed to get version information: ${errorMessage(error)}`);
        }
    });

// Debug command - Show debug information
program
    .command('debug')
    .description('Show debug information for troubleshooting')
    .option('-d, --db <database>', 'Show debug info for specific database')
    .action(async (options) => {
        console.log('🔧 Debug Information:');
        console.log('');

        // Environment info
        console.log('📋 Environment:');
        console.log(`   Node.js: ${process.version}`);
        console.log(`   Platform: ${process.platform}`);
        console.log(`   Architecture: ${process.arch}`);
        console.log(`   Working Directory: ${process.cwd()}`);
        console.log(`   NODE_ENV: ${process.env.NODE_ENV || 'undefined'}`);
        console.log('');

        // Database info
        console.log('🗄️  Databases:');
        const dbs = getDatabaseDirs();
        if (dbs.length === 0) {
            console.log('   No databases found');
        } else {
            dbs.forEach((db) => {
                console.log(`   - ${db}`);
                const schemaPath = getSchemaPath(db);
                console.log(
                    `     Schema: ${fs.existsSync(schemaPath) ? '✅ Found' : '❌ Missing'}`,
                );

                // Check for migrations
                const migrationsPath = path.join(path.dirname(schemaPath), 'migrations');
                const migrationsExist = fs.existsSync(migrationsPath);
                console.log(`     Migrations: ${migrationsExist ? '✅ Found' : '❌ Missing'}`);

                if (migrationsExist) {
                    const migrations = fs
                        .readdirSync(migrationsPath)
                        .filter((f) => f !== 'migration_lock.toml');
                    console.log(`     Migration count: ${migrations.length}`);
                }
            });
        }
        console.log('');

        // Prisma version
        try {
            console.log('🔍 Prisma CLI:');
            await runPackageBin('prisma', ['version']);
        } catch (_error) {
            console.log('❌ Prisma CLI not available');
        }

        // Specific database debug
        if (options.db) {
            console.log(`🔍 Database Debug: ${options.db}`);
            const schemaPath = getSchemaPath(options.db);

            if (fs.existsSync(schemaPath)) {
                try {
                    await executePrismaCommand(options.db, ['validate']);
                    console.log('✅ Schema is valid');
                } catch (_error) {
                    console.log('❌ Schema validation failed');
                }
            } else {
                console.log('❌ Schema file not found');
            }
        }
    });

// Help command - Show detailed usage examples and documentation
program
    .command('help')
    .description('Show detailed usage examples and documentation')
    .option('-l, --lang <language>', 'Language for help (en|ko)', 'en')
    .option('-c, --command <command>', 'Show help for specific command')
    .action((options) => {
        const lang = options.lang === 'ko' ? 'ko' : 'en';

        if (options.command) {
            showCommandHelp(options.command, lang);
        } else {
            showGeneralHelp(lang);
        }
    });

/**
 * Show general help with all commands
 */
function showGeneralHelp(lang: 'en' | 'ko') {
    const help = {
        en: {
            title: '🚀 Kusto-DB CLI - Complete Usage Guide',
            subtitle: 'CLI tool for managing Prisma databases in express.js-kusto project',
            commands: 'Available Commands:',
            examples: 'Quick Examples:',
            moreHelp: 'For detailed help on specific commands, use:',
            availableCommands: [
                { cmd: 'list', desc: 'List all available databases' },
                { cmd: 'generate', desc: 'Generate Prisma client for databases' },
                {
                    cmd: 'migrate',
                    desc: 'Manage Prisma migrations (dev, deploy, reset, status, diff, resolve, push)',
                },
                {
                    cmd: 'rollback',
                    desc: 'Rollback database migrations (DANGEROUS - requires confirmation)',
                },
                {
                    cmd: 'pull',
                    desc: 'Pull schema from database (DANGEROUS - requires confirmation)',
                },
                {
                    cmd: 'push',
                    desc: 'Push schema changes to database (DANGEROUS - requires confirmation)',
                },
                { cmd: 'seed', desc: 'Run database seeding scripts' },
                { cmd: 'execute', desc: 'Execute raw SQL commands against database' },
                { cmd: 'validate', desc: 'Validate Prisma schema files' },
                { cmd: 'studio', desc: 'Open Prisma Studio for database management' },
                { cmd: 'version', desc: 'Show Prisma CLI version information' },
                { cmd: 'debug', desc: 'Show debug information for troubleshooting' },
                { cmd: 'help', desc: 'Show this help or help for specific commands' },
            ],
            quickExamples: [
                'kusto db list                              # Show all databases',
                'kusto db migrate -d testdb1 -t dev -n "initial_migration"  # Create first migration',
                'kusto db migrate -d testdb1 -t status     # Check migration status',
                'kusto db rollback -d testdb1 --list       # List migrations for rollback',
                'kusto db rollback -d testdb1 -t 2 --preview  # Preview rollback to migration #2',
                'kusto db pull -d testdb1                  # Pull schema from database (DANGEROUS)',
                'kusto db push -d testdb1                  # Push schema to database (DANGEROUS)',
                'kusto db seed -d testdb1                  # Run database seeding (direct seed.ts)',
                'kusto db execute -d testdb1 -c "SELECT * FROM users"  # Execute SQL',
                'kusto db validate -a                      # Validate all schemas',
                'kusto db generate -a                      # Generate all clients',
                'kusto db studio -d testdb1                # Open database studio',
                'kusto db version                          # Show Prisma version',
                'kusto db debug -d testdb1                 # Show debug information',
            ],
        },
        ko: {
            title: '🚀 Kusto-DB CLI - 완전한 사용 가이드',
            subtitle: 'express.js-kusto 프로젝트의 Prisma 데이터베이스 관리 CLI 도구',
            commands: '사용 가능한 명령어:',
            examples: '빠른 예시:',
            moreHelp: '특정 명령어의 자세한 도움말을 보려면:',
            availableCommands: [
                { cmd: 'list', desc: '사용 가능한 모든 데이터베이스 목록 표시' },
                { cmd: 'generate', desc: '데이터베이스용 Prisma 클라이언트 생성' },
                {
                    cmd: 'migrate',
                    desc: 'Prisma 마이그레이션 관리 (dev, deploy, reset, status, diff, resolve, push)',
                },
                { cmd: 'pull', desc: '데이터베이스에서 스키마 가져오기 (위험 - 확인 필요)' },
                { cmd: 'push', desc: '스키마 변경사항을 데이터베이스에 푸시 (위험 - 확인 필요)' },
                { cmd: 'seed', desc: '데이터베이스 시딩 스크립트 실행' },
                { cmd: 'execute', desc: '데이터베이스에 대해 원시 SQL 명령 실행' },
                { cmd: 'validate', desc: 'Prisma 스키마 파일 검증' },
                { cmd: 'studio', desc: '데이터베이스 관리용 Prisma Studio 열기' },
                { cmd: 'version', desc: 'Prisma CLI 버전 정보 표시' },
                { cmd: 'debug', desc: '문제 해결을 위한 디버그 정보 표시' },
                { cmd: 'help', desc: '이 도움말 또는 특정 명령어 도움말 표시' },
            ],
            quickExamples: [
                'kusto db list                              # 모든 데이터베이스 표시',
                'kusto db migrate -d testdb1 -t dev -n "initial_migration"  # 첫 번째 마이그레이션 생성',
                'kusto db migrate -d testdb1 -t status     # 마이그레이션 상태 확인',
                'kusto db rollback -d testdb1 --list       # 롤백 가능한 마이그레이션 목록',
                'kusto db rollback -d testdb1 -t 2 --preview  # 마이그레이션 #2로 롤백 미리보기',
                'kusto db pull -d testdb1                  # 데이터베이스에서 스키마 가져오기 (위험)',
                'kusto db push -d testdb1                  # 스키마를 데이터베이스에 푸시 (위험)',
                'kusto db seed -d testdb1                  # 데이터베이스 시딩 실행 (직접 seed.ts)',
                'kusto db execute -d testdb1 -c "SELECT * FROM users"  # SQL 실행',
                'kusto db validate -a                      # 모든 스키마 검증',
                'kusto db generate -a                      # 모든 클라이언트 생성',
                'kusto db studio -d testdb1                # 데이터베이스 스튜디오 열기',
                'kusto db version                          # Prisma 버전 표시',
                'kusto db debug -d testdb1                 # 디버그 정보 표시',
            ],
        },
    };

    const h = help[lang];

    console.log(`\n${h.title}`);
    console.log(`${h.subtitle}\n`);

    console.log(`📚 ${h.commands}`);
    h.availableCommands.forEach((cmd) => {
        console.log(`  ${cmd.cmd.padEnd(12)} - ${cmd.desc}`);
    });

    console.log(`\n⚡ ${h.examples}`);
    h.quickExamples.forEach((example) => {
        console.log(`  ${example}`);
    });

    console.log(`\n💡 ${h.moreHelp}`);
    console.log(`  kusto db help -c <command> [--lang ko]`);
    console.log(`  kusto db help --lang ko                 # Korean help`);
    console.log('');
}

/**
 * Show help for specific command
 */
function showCommandHelp(command: string, lang: 'en' | 'ko') {
    const commandHelp = {
        en: {
            list: {
                title: '📋 List Command',
                description: 'Lists all available databases in src/app/db directory',
                usage: 'Usage: kusto db list',
                examples: ['kusto db list                    # Show all databases'],
            },
            generate: {
                title: '🔧 Generate Command',
                description: 'Generate Prisma client for one or all databases',
                usage: 'Usage: kusto db generate [options]',
                options: [
                    '-d, --db <database>    Generate for specific database',
                    '-a, --all             Generate for all databases (default)',
                ],
                examples: [
                    'kusto db generate -d testdb1     # Generate for testdb1 only',
                    'kusto db generate -a             # Generate for all databases',
                    'kusto db generate                # Same as --all',
                ],
            },
            migrate: {
                title: '🔄 Migrate Command',
                description: 'Manage Prisma migrations with various operations',
                usage: 'Usage: kusto db migrate [options]',
                options: [
                    '-d, --db <database>           Target specific database',
                    '-a, --all                     Target all databases',
                    '-t, --type <type>             Migration type (dev|deploy|reset|status|diff|resolve|push)',
                    '-n, --name <name>             Migration name (required for dev)',
                    '--create-only                 Create migration without applying (dev only)',
                    '--from-empty                  Diff source: an empty database',
                    '--from-schema <file>          Diff source: a schema file',
                    '--from-config-datasource      Diff source: the configured database',
                    "--to-schema <file>            Diff target (default: the database's schema.prisma)",
                    '--to-config-datasource        Diff target: the configured database',
                    '--script                      Print SQL instead of a summary (diff only)',
                    '--applied <migration>         Mark as applied (resolve only)',
                    '--rolled-back <migration>     Mark as rolled back (resolve only)',
                ],
                examples: [
                    'kusto db migrate -d testdb1 -t dev -n "add_users"      # Create and apply migration',
                    'kusto db migrate -d testdb1 -t dev -n "test" --create-only  # Create only',
                    'kusto db migrate -a -t deploy                         # Deploy all databases',
                    'kusto db migrate -d testdb1 -t status                 # Check migration status',
                    'kusto db migrate -d testdb1 -t reset                  # Reset database (dev only)',
                    'kusto db migrate -d testdb1 -t diff --from-empty      # Show schema diff',
                ],
            },
            studio: {
                title: '🖥️ Studio Command',
                description: 'Open Prisma Studio for database management and data viewing',
                usage: 'Usage: kusto db studio -d <database>',
                options: ['-d, --db <database>    Database to open in Prisma Studio (required)'],
                examples: [
                    'kusto db studio -d testdb1       # Open Prisma Studio for testdb1',
                    'kusto db studio -d testdb2       # Open Prisma Studio for testdb2',
                ],
            },
            pull: {
                title: '📥 Pull Command (DANGEROUS)',
                description:
                    'Pull schema from database to update Prisma schema. This overwrites your current schema!',
                usage: 'Usage: kusto db pull [options]',
                options: [
                    '-d, --db <database>    Pull schema for specific database',
                    '-a, --all             Pull schema for all databases',
                    '--force               Force pull even if schema changes would be lost',
                    '--print               Print the schema instead of writing to file',
                ],
                examples: [
                    'kusto db pull -d testdb1         # Pull schema from testdb1 (requires confirmation)',
                    'kusto db pull -a                 # Pull schema for all databases',
                    'kusto db pull -d testdb1 --print # Show schema without writing to file',
                    'kusto db pull -d testdb1 --force # Force pull without additional warnings',
                ],
                warning:
                    '🚨 This command requires double security confirmation as it overwrites your schema!',
            },
            push: {
                title: '📤 Push Command (DANGEROUS)',
                description: 'Push Prisma schema changes to database. This can cause data loss!',
                usage: 'Usage: kusto db push [options]',
                options: [
                    '-d, --db <database>        Push schema for specific database',
                    '-a, --all                 Push schema for all databases',
                    '--accept-data-loss        Accept data loss during push',
                    '--force-reset             Force reset the database before push',
                ],
                examples: [
                    'kusto db push -d testdb1                    # Push schema to testdb1 (requires confirmation)',
                    'kusto db push -a                           # Push schema for all databases',
                    'kusto db push -d testdb1 --accept-data-loss # Push accepting potential data loss',
                ],
                warning:
                    '🚨 This command requires double security confirmation as it can cause data loss!',
            },
            seed: {
                title: '🌱 Seed Command',
                description: 'Run database seeding scripts to populate database with initial data',
                usage: 'Usage: kusto db seed [options]',
                options: [
                    '-d, --db <database>    Seed specific database',
                    '-a, --all             Seed all databases',
                ],
                examples: [
                    'kusto db seed -d testdb1         # Run seeding for testdb1 (direct seed.ts)',
                    'kusto db seed -a                 # Run seeding for all databases (direct seed.ts)',
                ],
                notes: [
                    '📄 Executes seed.ts files directly using ts-node',
                    '📁 Seed files should be located at src/app/db/{database}/seed.ts',
                ],
            },
            execute: {
                title: '🗃️ Execute Command',
                description: 'Execute raw SQL commands against database',
                usage: 'Usage: kusto db execute [options]',
                options: [
                    '-d, --db <database>       Target database (required)',
                    '-f, --file <file>         SQL file to execute',
                    '-c, --command <command>   SQL command to execute',
                ],
                examples: [
                    'kusto db execute -d testdb1 -c "SELECT * FROM users"     # Execute SQL command',
                    'kusto db execute -d testdb1 -f ./scripts/cleanup.sql     # Execute SQL file',
                    'kusto db execute -d testdb1 -c "UPDATE users SET active = true"  # Update query',
                ],
            },
            validate: {
                title: '🔍 Validate Command',
                description: 'Validate Prisma schema files for syntax and consistency',
                usage: 'Usage: kusto db validate [options]',
                options: [
                    '-d, --db <database>    Validate specific database schema',
                    '-a, --all             Validate all database schemas (default)',
                ],
                examples: [
                    'kusto db validate -d testdb1     # Validate testdb1 schema only',
                    'kusto db validate -a             # Validate all schemas',
                    'kusto db validate                # Same as --all',
                ],
            },
            version: {
                title: '📦 Version Command',
                description: 'Show Prisma CLI version information',
                usage: 'Usage: kusto db version',
                examples: ['kusto db version                 # Show Prisma CLI version info'],
            },
            debug: {
                title: '🔧 Debug Command',
                description: 'Show debug information for troubleshooting',
                usage: 'Usage: kusto db debug [options]',
                options: ['-d, --db <database>    Show debug info for specific database'],
                examples: [
                    'kusto db debug                   # Show general debug information',
                    'kusto db debug -d testdb1        # Show debug info for testdb1',
                ],
            },
            rollback: {
                title: '🔄 Rollback Command',
                description: 'Rollback database migrations (DANGEROUS - can cause data loss)',
                warning:
                    '⚠️  WARNING: This operation can cause data loss! Always backup your database first.',
                usage: 'Usage: kusto db rollback -d <database> [options]',
                options: [
                    '-d, --db <database>       Specific database to rollback (required)',
                    '-t, --target <target>     Target migration (number, name, or partial name)',
                    '-l, --list               List available migrations for rollback',
                    '-m, --method <method>    Rollback method: manual, down, point-in-time (default: manual)',
                    '-n, --name <name>        Name for the reverse migration (down method)',
                    '--preview                Preview rollback actions without executing',
                ],
                methods: [
                    '🔧 manual         Remove target and later migrations, then reset database',
                    '⬇️  down           Create reverse migration to undo changes',
                    '⏰ point-in-time  Reset to specific migration (backup future migrations)',
                ],
                examples: [
                    'kusto db rollback -d testdb1 --list                    # List available migrations',
                    'kusto db rollback -d testdb1 -t 2 --preview            # Preview rollback to migration #2',
                    'kusto db rollback -d testdb1 -t 20241215123456_add_users -m manual  # Manual rollback',
                    'kusto db rollback -d testdb1 -t "add_users" -m down    # Create down migration',
                    'kusto db rollback -d testdb1 -t 3 -m point-in-time     # Point-in-time rollback',
                ],
            },
            help: {
                title: '❓ Help Command',
                description: 'Show usage information and examples for commands',
                usage: 'Usage: kusto db help [options]',
                options: [
                    '-l, --lang <language>     Language for help (en|ko, default: en)',
                    '-c, --command <command>   Show help for specific command',
                ],
                examples: [
                    'kusto db help                    # Show general help in English',
                    'kusto db help --lang ko          # Show general help in Korean',
                    'kusto db help -c migrate         # Show migrate command help',
                    'kusto db help -c migrate --lang ko  # Show migrate help in Korean',
                ],
            },
        },
        ko: {
            list: {
                title: '📋 List 명령어',
                description: 'src/app/db 디렉토리의 모든 사용 가능한 데이터베이스를 나열합니다',
                usage: '사용법: kusto db list',
                examples: ['kusto db list                    # 모든 데이터베이스 표시'],
            },
            generate: {
                title: '🔧 Generate 명령어',
                description: '하나 또는 모든 데이터베이스용 Prisma 클라이언트를 생성합니다',
                usage: '사용법: kusto db generate [옵션]',
                options: [
                    '-d, --db <database>    특정 데이터베이스용 생성',
                    '-a, --all             모든 데이터베이스용 생성 (기본값)',
                ],
                examples: [
                    'kusto db generate -d testdb1     # testdb1만 생성',
                    'kusto db generate -a             # 모든 데이터베이스 생성',
                    'kusto db generate                # --all과 동일',
                ],
            },
            migrate: {
                title: '🔄 Migrate 명령어',
                description: '다양한 작업으로 Prisma 마이그레이션을 관리합니다',
                usage: '사용법: kusto db migrate [옵션]',
                options: [
                    '-d, --db <database>           특정 데이터베이스 대상',
                    '-a, --all                     모든 데이터베이스 대상',
                    '-t, --type <type>             마이그레이션 타입 (dev|deploy|reset|status|diff|resolve|push)',
                    '-n, --name <name>             마이그레이션 이름 (dev에 필수)',
                    '--create-only                 적용하지 않고 마이그레이션만 생성 (dev만)',
                    '--from-empty                  diff 기준: 빈 데이터베이스',
                    '--from-schema <file>          diff 기준: 스키마 파일',
                    '--from-config-datasource      diff 기준: 설정된 데이터베이스',
                    '--to-schema <file>            diff 대상 (기본값: 그 DB 의 schema.prisma)',
                    '--to-config-datasource        diff 대상: 설정된 데이터베이스',
                    '--script                      요약 대신 SQL 출력 (diff만)',
                    '--applied <migration>         적용된 것으로 표시 (resolve만)',
                    '--rolled-back <migration>     롤백된 것으로 표시 (resolve만)',
                ],
                examples: [
                    'kusto db migrate -d testdb1 -t dev -n "add_users"      # 마이그레이션 생성 및 적용',
                    'kusto db migrate -d testdb1 -t dev -n "test" --create-only  # 생성만',
                    'kusto db migrate -a -t deploy                         # 모든 데이터베이스 배포',
                    'kusto db migrate -d testdb1 -t status                 # 마이그레이션 상태 확인',
                    'kusto db migrate -d testdb1 -t reset                  # 데이터베이스 리셋 (개발만)',
                    'kusto db migrate -d testdb1 -t diff --from-empty      # 스키마 차이점 표시',
                ],
            },
            studio: {
                title: '🖥️ Studio 명령어',
                description: '데이터베이스 관리 및 데이터 보기를 위한 Prisma Studio를 엽니다',
                usage: '사용법: kusto db studio -d <database>',
                options: ['-d, --db <database>    Prisma Studio에서 열 데이터베이스 (필수)'],
                examples: [
                    'kusto db studio -d testdb1       # testdb1용 Prisma Studio 열기',
                    'kusto db studio -d testdb2       # testdb2용 Prisma Studio 열기',
                ],
            },
            pull: {
                title: '📥 Pull 명령어 (위험)',
                description:
                    'Prisma 스키마를 업데이트하기 위해 데이터베이스에서 스키마를 가져옵니다. 현재 스키마를 덮어씁니다!',
                usage: '사용법: kusto db pull [옵션]',
                options: [
                    '-d, --db <database>    특정 데이터베이스 스키마 가져오기',
                    '-a, --all             모든 데이터베이스 스키마 가져오기',
                    '--force               스키마 변경사항이 손실되어도 강제 가져오기',
                    '--print               파일에 쓰지 않고 스키마만 출력',
                ],
                examples: [
                    'kusto db pull -d testdb1         # testdb1에서 스키마 가져오기 (확인 필요)',
                    'kusto db pull -a                 # 모든 데이터베이스 스키마 가져오기',
                    'kusto db pull -d testdb1 --print # 파일에 쓰지 않고 스키마만 표시',
                    'kusto db pull -d testdb1 --force # 추가 경고 없이 강제 가져오기',
                ],
                warning: '🚨 이 명령어는 스키마를 덮어쓰므로 이중 보안 확인이 필요합니다!',
            },
            push: {
                title: '📤 Push 명령어 (위험)',
                description:
                    'Prisma 스키마 변경사항을 데이터베이스에 푸시합니다. 데이터 손실이 발생할 수 있습니다!',
                usage: '사용법: kusto db push [옵션]',
                options: [
                    '-d, --db <database>        특정 데이터베이스에 스키마 푸시',
                    '-a, --all                 모든 데이터베이스에 스키마 푸시',
                    '--accept-data-loss        푸시 중 데이터 손실 허용',
                    '--force-reset             푸시 전 데이터베이스 강제 리셋',
                ],
                examples: [
                    'kusto db push -d testdb1                    # testdb1에 스키마 푸시 (확인 필요)',
                    'kusto db push -a                           # 모든 데이터베이스에 스키마 푸시',
                    'kusto db push -d testdb1 --accept-data-loss # 잠재적 데이터 손실 허용하고 푸시',
                ],
                warning:
                    '🚨 이 명령어는 데이터 손실을 야기할 수 있으므로 이중 보안 확인이 필요합니다!',
            },
            seed: {
                title: '🌱 Seed 명령어',
                description:
                    '초기 데이터로 데이터베이스를 채우기 위해 데이터베이스 시딩 스크립트를 실행합니다',
                usage: '사용법: kusto db seed [옵션]',
                options: [
                    '-d, --db <database>    특정 데이터베이스 시딩',
                    '-a, --all             모든 데이터베이스 시딩',
                ],
                examples: [
                    'kusto db seed -d testdb1         # testdb1 시딩 실행 (직접 seed.ts)',
                    'kusto db seed -a                 # 모든 데이터베이스 시딩 실행 (직접 seed.ts)',
                ],
                notes: [
                    '📄 ts-node를 사용하여 seed.ts 파일을 직접 실행합니다',
                    '📁 시드 파일은 src/app/db/{database}/seed.ts에 위치해야 합니다',
                ],
            },
            execute: {
                title: '🗃️ Execute 명령어',
                description: '데이터베이스에 대해 원시 SQL 명령을 실행합니다',
                usage: '사용법: kusto db execute [옵션]',
                options: [
                    '-d, --db <database>       대상 데이터베이스 (필수)',
                    '-f, --file <file>         실행할 SQL 파일',
                    '-c, --command <command>   실행할 SQL 명령',
                ],
                examples: [
                    'kusto db execute -d testdb1 -c "SELECT * FROM users"     # SQL 명령 실행',
                    'kusto db execute -d testdb1 -f ./scripts/cleanup.sql     # SQL 파일 실행',
                    'kusto db execute -d testdb1 -c "UPDATE users SET active = true"  # 업데이트 쿼리',
                ],
            },
            validate: {
                title: '🔍 Validate 명령어',
                description: '구문과 일관성을 위해 Prisma 스키마 파일을 검증합니다',
                usage: '사용법: kusto db validate [옵션]',
                options: [
                    '-d, --db <database>    특정 데이터베이스 스키마 검증',
                    '-a, --all             모든 데이터베이스 스키마 검증 (기본값)',
                ],
                examples: [
                    'kusto db validate -d testdb1     # testdb1 스키마만 검증',
                    'kusto db validate -a             # 모든 스키마 검증',
                    'kusto db validate                # --all과 동일',
                ],
            },
            version: {
                title: '📦 Version 명령어',
                description: 'Prisma CLI 버전 정보를 표시합니다',
                usage: '사용법: kusto db version',
                examples: ['kusto db version                 # Prisma CLI 버전 정보 표시'],
            },
            debug: {
                title: '🔧 Debug 명령어',
                description: '문제 해결을 위한 디버그 정보를 표시합니다',
                usage: '사용법: kusto db debug [옵션]',
                options: ['-d, --db <database>    특정 데이터베이스의 디버그 정보 표시'],
                examples: [
                    'kusto db debug                   # 일반 디버그 정보 표시',
                    'kusto db debug -d testdb1        # testdb1의 디버그 정보 표시',
                ],
            },
            rollback: {
                title: '🔄 Rollback 명령어',
                description: '데이터베이스 마이그레이션을 롤백합니다 (위험 - 데이터 손실 가능)',
                warning:
                    '⚠️  경고: 이 작업은 데이터 손실을 야기할 수 있습니다! 항상 데이터베이스를 먼저 백업하세요.',
                usage: '사용법: kusto db rollback -d <database> [옵션]',
                options: [
                    '-d, --db <database>       롤백할 특정 데이터베이스 (필수)',
                    '-t, --target <target>     대상 마이그레이션 (번호, 이름, 또는 부분 이름)',
                    '-l, --list               롤백 가능한 마이그레이션 목록 표시',
                    '-m, --method <method>    롤백 방법: manual, down, point-in-time (기본값: manual)',
                    '-n, --name <name>        역방향 마이그레이션 이름 (down 방법)',
                    '--preview                실행하지 않고 롤백 작업 미리보기',
                ],
                methods: [
                    '🔧 manual         대상과 이후 마이그레이션을 빼고 데이터베이스 리셋',
                    '⬇️  down           변경사항을 되돌리는 역방향 마이그레이션 생성',
                    '⏰ point-in-time  특정 마이그레이션으로 리셋 (이후 마이그레이션 백업)',
                ],
                examples: [
                    'kusto db rollback -d testdb1 --list                    # 사용 가능한 마이그레이션 목록',
                    'kusto db rollback -d testdb1 -t 2 --preview            # 마이그레이션 #2로 롤백 미리보기',
                    'kusto db rollback -d testdb1 -t 20241215123456_add_users -m manual  # 수동 롤백',
                    'kusto db rollback -d testdb1 -t "add_users" -m down    # 다운 마이그레이션 생성',
                    'kusto db rollback -d testdb1 -t 3 -m point-in-time     # 특정 시점 롤백',
                ],
            },
            help: {
                title: '❓ Help 명령어',
                description: '명령어의 사용 정보와 예시를 표시합니다',
                usage: '사용법: kusto db help [옵션]',
                options: [
                    '-l, --lang <language>     도움말 언어 (en|ko, 기본값: en)',
                    '-c, --command <command>   특정 명령어 도움말 표시',
                ],
                examples: [
                    'kusto db help                    # 영어로 일반 도움말 표시',
                    'kusto db help --lang ko          # 한국어로 일반 도움말 표시',
                    'kusto db help -c migrate         # migrate 명령어 도움말 표시',
                    'kusto db help -c migrate --lang ko  # 한국어로 migrate 도움말 표시',
                ],
            },
        },
    };
    const helpData = (commandHelp as any)[lang]?.[command];

    if (!helpData) {
        const errorMsg =
            lang === 'ko'
                ? `❌ 알 수 없는 명령어: ${command}\n사용 가능한 명령어: list, generate, migrate, rollback, pull, push, seed, execute, validate, studio, version, debug, help`
                : `❌ Unknown command: ${command}\nAvailable commands: list, generate, migrate, rollback, pull, push, seed, execute, validate, studio, version, debug, help`;
        console.log(errorMsg);
        return;
    }

    console.log(`\n${helpData.title}`);
    console.log(`${helpData.description}\n`);

    // Show warning for dangerous commands
    if ('warning' in helpData && helpData.warning) {
        console.log(`${helpData.warning}\n`);
    }

    console.log(`📝 ${helpData.usage}`);
    if ('options' in helpData && helpData.options) {
        const optionsTitle = lang === 'ko' ? '⚙️ 옵션:' : '⚙️ Options:';
        console.log(`\n${optionsTitle}`);
        helpData.options.forEach((option: string) => {
            console.log(`  ${option}`);
        });
    }

    if ('methods' in helpData && helpData.methods) {
        const methodsTitle = lang === 'ko' ? '🛠️ 롤백 방법:' : '🛠️ Rollback Methods:';
        console.log(`\n${methodsTitle}`);
        helpData.methods.forEach((method: string) => {
            console.log(`  ${method}`);
        });
    }

    const examplesTitle = lang === 'ko' ? '💡 예시:' : '💡 Examples:';
    console.log(`\n${examplesTitle}`);
    helpData.examples.forEach((example: string) => {
        console.log(`  ${example}`);
    });
    console.log('');
}

/**
 * Force wait with countdown for production operations
 */
async function forceWaitCountdown(operation: string, seconds: number = 30): Promise<void> {
    console.log(`\n⏳ PRODUCTION SAFETY: You are about to perform "${operation}" operation`);
    console.log(
        `🔒 This operation requires a ${seconds}-second safety wait period for production environments.`,
    );
    console.log(`⚠️  Please use this time to double-check your deployment configuration.\n`);

    for (let i = seconds; i > 0; i--) {
        // Create a progress bar
        const progress = Math.round(((seconds - i) / seconds) * 20);
        const progressBar = '█'.repeat(progress) + '░'.repeat(20 - progress);

        // Calculate time display
        const minutes = Math.floor(i / 60);
        const remainingSeconds = i % 60;
        const timeDisplay =
            minutes > 0
                ? `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`
                : `${remainingSeconds}s`;

        process.stdout.write(`\r🕐 Waiting: [${progressBar}] ${timeDisplay} remaining...`);

        await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    console.log('\n✅ Safety wait period completed. Proceeding with operation...\n');
}

/**
 * Check if operation requires forced wait
 */
async function checkForceWait(operation: string): Promise<void> {
    if (FORCE_WAIT_OPERATIONS.includes(operation)) {
        await forceWaitCountdown(operation);
    }
}

// 통합 CLI(kusto)가 이 program 을 'db' 서브커맨드로 마운트할 수 있도록 export 한다.
export { program };

// 단독 실행(npm run db / node kusto-db-cli)일 때만 인자를 파싱한다.
// import(테스트·통합 CLI) 시에는 파싱하지 않는다(과거엔 import 만으로도 parse 가 돌았음).
if (require.main === module) {
    program.parse(process.argv);
    if (!process.argv.slice(2).length) {
        program.outputHelp();
    }
}
