import * as fs from 'fs';

/**
 * 업데이트 패키지에 담는 의존성 목록.
 *
 * `package.json` 은 사용자 소유라 업데이트가 고치지 않는다. 그래서 새 버전이 요구하는 버전을
 * 별도 파일로 담아 보내고, 적용할 때 프로젝트와 다른 항목을 알려 준다.
 */
export const DEPENDENCIES_FILE = 'framework-dependencies.json';

export interface DependencyLists {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
}

export interface DependencyDifference {
    name: string;
    installed?: string;
    required: string;
}

/** `package.json` 형식의 파일에서 의존성 목록만 읽는다. */
export function readDependencies(filePath: string): DependencyLists {
    const content = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<DependencyLists>;
    return {
        dependencies: content.dependencies ?? {},
        devDependencies: content.devDependencies ?? {},
    };
}

/** 버전 범위가 다르거나 없는 항목. 프로젝트가 dependencies/devDependencies 어디에 두었는지는 따지지 않는다. */
export function dependencyDifferences(
    project: DependencyLists,
    framework: DependencyLists,
): DependencyDifference[] {
    const installed = { ...project.devDependencies, ...project.dependencies };
    const required = { ...framework.devDependencies, ...framework.dependencies };
    return Object.entries(required)
        .filter(([name, version]) => installed[name] !== version)
        .map(([name, version]) => {
            const current = installed[name];
            return current === undefined
                ? { name, required: version }
                : { name, installed: current, required: version };
        });
}
