import { folderNameToEnvVarName } from '@lib/data/database/dbNaming';
import { parsePrismaSchema } from '@lib/data/database/prismaSchemaParser';

/**
 * DB 접속 주소를 정하는 단일 출처 — 서버(prismaManager)와 `kusto db` CLI 가 함께 쓴다.
 * 각자 해석하면 같은 폴더를 두고 서버와 마이그레이션이 서로 다른 DB 에 붙는다.
 *
 * 순서:
 *   1. 스키마의 `url = env("NAME")` → NAME
 *   2. 폴더 이름 규칙 `{FOLDER}__KUSTO_RDB_URL`
 *   3. (예전 동작) 2 의 변수가 비어 있고 주석 처리된 `// url = env("NAME")` 의 NAME 이 살아 있으면 NAME.
 *      `origin: 'commented-url'` 로 알려 주므로 호출부가 경고를 남긴다.
 */
export interface DatabaseUrlResolution {
    /** 값을 읽은(또는 값이 없을 때 설정해야 할) 환경변수 이름 */
    envVarName: string;
    origin: 'schema' | 'convention' | 'commented-url';
    /** 환경변수가 비어 있으면 없다. */
    url?: string;
}

export function resolveDatabaseUrl(
    schemaContent: string,
    folderName: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
): DatabaseUrlResolution {
    const resolution = (
        envVarName: string,
        origin: DatabaseUrlResolution['origin'],
    ): DatabaseUrlResolution => {
        const url = env[envVarName];
        return url ? { envVarName, origin, url } : { envVarName, origin };
    };

    const datasource = parsePrismaSchema(schemaContent).datasource;
    if (datasource?.urlEnvVar) return resolution(datasource.urlEnvVar, 'schema');

    const convention = resolution(folderNameToEnvVarName(folderName), 'convention');
    if (convention.url === undefined && datasource?.commentedUrlEnvVar) {
        const legacy = resolution(datasource.commentedUrlEnvVar, 'commented-url');
        if (legacy.url !== undefined) return legacy;
    }
    return convention;
}
