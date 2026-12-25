import type { Config } from 'jest';
import { pathsToModuleNameMapper } from 'ts-jest';
import * as fs from 'fs';
import * as path from 'path';

// 별칭은 tsconfig.json 의 paths 에서만 관리한다.
const tsconfig = JSON.parse(fs.readFileSync(path.join(__dirname, 'tsconfig.json'), 'utf-8')) as {
    compilerOptions: { paths: Record<string, string[]> };
};

const config: Config = {
    testEnvironment: 'node',
    testMatch: ['**/tests/**/*.test.ts'],
    // 빌드 결과에도 Prisma 클라이언트의 package.json 이 있어 이름이 겹친다.
    modulePathIgnorePatterns: ['<rootDir>/dist/'],
    moduleNameMapper: pathsToModuleNameMapper(tsconfig.compilerOptions.paths, {
        prefix: '<rootDir>/',
    }),
    transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
    },
};

export default config;
