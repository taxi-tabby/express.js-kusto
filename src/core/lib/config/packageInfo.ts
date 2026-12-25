import { getProject } from '@core/register';

/**
 * 앱 name/version/description 접근 단일 출처 (SSOT).
 *
 * 과거 crudHelpers / errorHandler / documentationGenerator 가 각자
 * package.json 을 읽고 서로 다른 fallback(kusto-server vs kusto-api)을 들고 있어
 * JSON:API meta.implementation 과 OpenAPI info.title 의 앱 이름이 어긋날 수 있었다. 값은 `kusto generate` 가
 * 프로젝트의 package.json 에서 읽어 `registerProject({ app })` 로 넘긴다.
 */

export interface PackageInfo {
    name: string;
    version: string;
    description?: string | undefined;
}

const FALLBACK: PackageInfo = { name: 'kusto-server', version: '0.0.0' };

/** 등록된 앱 정보(등록 전에는 fallback). */
export function getPackageInfo(): PackageInfo {
    return { ...FALLBACK, ...getProject().app };
}

/** JSON:API meta.implementation 문자열 ("name v version"). */
export function getImplementationString(): string {
    const { name, version } = getPackageInfo();
    return `${name} v${version}`;
}
