/** 배포 패키지의 구성. 버전 범위는 루트 `package.json` 에서 가져온다. */

/** 패키지에 넣지 않는 `src/core` 의 파일. 모두 zip 업데이트 전용이다. */
const UNPACKAGED = ['updater', 'cli/zipUpdate.ts'];

const DEPENDENCIES = [
    // 공개 타입이 쓴다.
    '@types/express',
    '@types/express-serve-static-core',
    '@types/multer',
    '@types/qs',
    'body-parser',
    'commander',
    'cookie-parser',
    'cors',
    'dotenv',
    // 기본 view 엔진. Express 가 이름으로 싣는다.
    'ejs',
    'helmet',
    'module-alias',
    'multer',
    'qs',
    'winston',
    'winston-daily-rotate-file',
];

/** 루트 `package.json` 에 없는 패키지의 버전 범위. `@types/express` 가 쓰는 범위와 같다. */
const EXTRA_RANGES = { '@types/express-serve-static-core': '^5.0.0' };

const PEERS = ['@prisma/client', 'express', 'prisma', 'ts-node', 'typescript'];

/** 그 DB 를 쓰는 프로젝트만 설치한다. 값은 버전 범위를 따올 루트 패키지 이름. */
const OPTIONAL_PEERS = {
    '@prisma/adapter-better-sqlite3': '@prisma/adapter-better-sqlite3',
    '@prisma/adapter-mariadb': '@prisma/client',
    '@prisma/adapter-pg': '@prisma/adapter-pg',
};

/**
 * 계속 지원하는 경로(`src/core` 기준, 확장자 제외). `exports` 가 된다.
 *
 * 프로젝트의 별칭은 파일을 직접 가리켜 목록 밖의 파일도 열리지만, 그런 경로는 예고 없이 바뀔 수 있다.
 * 문서와 `src/app` 안내에 나오는 경로가 모두 여기 있는지 `public-paths.test.ts` 가 검사한다.
 */
const PUBLIC_PATHS = [
    'index',
    'register',
    // 프로젝트의 `src/index.ts` 가 쓴다.
    'bootstrap/Core',
    'external/moduleAliases',
    'lib/config/bootEnv',
    'lib/config/environmentLoader',
    'scripts/ensureGenerated',
    // 앱 코드가 쓴다.
    'external/util',
    'external/winston',
    'lib/crud/jsonApiConstants',
    'lib/data/bootFailure',
    'lib/data/database/baseRepository',
    'lib/data/database/dbNaming',
    'lib/data/database/prismaManager',
    'lib/data/database/repositoryManager',
    'lib/data/di/dependencyInjector',
    'lib/data/di/kustoManager',
    'lib/http/errors/errorCodes',
    'lib/http/errors/errorFormatter',
    'lib/http/errors/httpRejection',
    'lib/http/routing/expressRouter',
    'lib/http/routing/globalMiddleware',
    'lib/http/routing/middlewareHelpers',
    'lib/http/validation/requestHandler',
    'lib/http/validation/validator',
    'lib/types/express-extensions',
];

module.exports = { DEPENDENCIES, EXTRA_RANGES, OPTIONAL_PEERS, PEERS, PUBLIC_PATHS, UNPACKAGED };
