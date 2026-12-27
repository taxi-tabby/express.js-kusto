const fs = require('fs');
const path = require('path');
const { pathsToModuleNameMapper } = require('ts-jest');

// 별칭은 tsconfig.json 의 paths 에서만 관리한다.
const tsconfig = JSON.parse(fs.readFileSync(path.join(__dirname, 'tsconfig.json'), 'utf-8'));

/** @type {import('jest').Config} */
module.exports = {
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
