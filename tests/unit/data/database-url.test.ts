import { resolveDatabaseUrl } from '@lib/data/database/databaseUrl';

/**
 * 서버(prismaManager)와 CLI(kusto db)가 같은 스키마를 두고 서로 다른 DB 에 붙던 문제를 막는다.
 * 둘 다 이 함수 하나로 환경변수 이름을 정한다.
 */
const withDatasource = (body: string): string =>
    `datasource db {\n  provider = "postgresql"\n${body}\n}\nmodel A {\n  id String @id\n}\n`;

describe('resolveDatabaseUrl', () => {
    it('스키마에 url = env() 가 있으면 그 변수를 쓴다', () => {
        const result = resolveDatabaseUrl(withDatasource('  url = env("APP_DB")'), 'main', {
            APP_DB: 'postgresql://app',
            MAIN__KUSTO_RDB_URL: 'postgresql://convention',
        });
        expect(result).toEqual({ envVarName: 'APP_DB', origin: 'schema', url: 'postgresql://app' });
    });

    it('url 이 없으면 폴더 이름 규칙을 쓴다', () => {
        const result = resolveDatabaseUrl(withDatasource(''), 'myData', {
            MY_DATA__KUSTO_RDB_URL: 'postgresql://convention',
        });
        expect(result).toEqual({
            envVarName: 'MY_DATA__KUSTO_RDB_URL',
            origin: 'convention',
            url: 'postgresql://convention',
        });
    });

    it('주석 처리된 url 의 변수가 살아 있어도 폴더 이름 규칙의 변수가 이긴다', () => {
        const result = resolveDatabaseUrl(withDatasource('  // url = env("OLD_DB")'), 'main', {
            OLD_DB: 'postgresql://old',
            MAIN__KUSTO_RDB_URL: 'postgresql://new',
        });
        expect(result.url).toBe('postgresql://new');
        expect(result.origin).toBe('convention');
    });

    it('폴더 이름 규칙의 변수가 없을 때만 주석 처리된 url 을 예전 방식으로 인정하고 그렇다고 알린다', () => {
        const result = resolveDatabaseUrl(withDatasource('  // url = env("OLD_DB")'), 'main', {
            OLD_DB: 'postgresql://old',
        });
        expect(result).toEqual({
            envVarName: 'OLD_DB',
            origin: 'commented-url',
            url: 'postgresql://old',
        });
    });

    it('어느 변수도 없으면 url 없이 설정해야 할 변수 이름을 돌려준다', () => {
        expect(resolveDatabaseUrl(withDatasource('  // url = env("OLD_DB")'), 'main', {})).toEqual({
            envVarName: 'MAIN__KUSTO_RDB_URL',
            origin: 'convention',
        });
        expect(resolveDatabaseUrl(withDatasource('  url = env("APP_DB")'), 'main', {})).toEqual({
            envVarName: 'APP_DB',
            origin: 'schema',
        });
    });

    it('빈 문자열은 설정되지 않은 것으로 본다', () => {
        const result = resolveDatabaseUrl(withDatasource('  // url = env("OLD_DB")'), 'main', {
            OLD_DB: 'postgresql://old',
            MAIN__KUSTO_RDB_URL: '',
        });
        expect(result.origin).toBe('commented-url');
    });
});
