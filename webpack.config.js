const path = require('path');
const webpack = require('webpack');
const fs = require('fs');

// 단일 소스: tsconfig.json 의 compilerOptions.paths 에서 webpack resolve.alias 를 파생한다.
// 별칭을 tsconfig 한 곳에서만 관리하므로 webpack 이 tsconfig 와 drift 할 수 없다.
function buildAliasesFromTsconfig() {
    const tsconfig = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'tsconfig.json'), 'utf-8'));
    const paths = (tsconfig.compilerOptions && tsconfig.compilerOptions.paths) || {};
    const alias = {};
    for (const [key, targets] of Object.entries(paths)) {
        const aliasKey = key.replace(/\/\*$/, '');
        const target = (targets[0] || '.').replace(/\/\*$/, '').replace(/^\.\//, '') || '.';
        alias[aliasKey] = path.resolve(__dirname, target);
    }
    return alias;
}

// 번들 밖에서 읽는 파일을 dist 로 복사한다. DB 가 없는 서비스에는 src/app/db 가 없다.
function copyAssets(root, outDir) {
    const copy = (from, to, isWanted = () => true) => {
        const source = path.resolve(root, from);
        for (const entry of fs.readdirSync(source, { recursive: true, withFileTypes: true })) {
            const file = path.join(entry.parentPath, entry.name);
            const name = path.relative(source, file);
            if (!entry.isFile() || !isWanted(name.split(path.sep))) continue;
            const target = path.join(outDir, to, name);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.copyFileSync(file, target);
        }
    };
    copy('src/app/views', 'views');
    copy('public', 'public');
    if (!fs.existsSync(path.resolve(root, 'src/app/db'))) return;
    // Prisma 클라이언트와 스키마
    copy('src/app/db', 'src/app/db', (parts) => {
        if (parts.includes('node_modules')) return false;
        return parts.at(-1) === 'schema.prisma' || parts.slice(0, -1).includes('client');
    });
}

// node_modules 최상위의 패키지는 번들에 넣지 않고 실행할 때 싣는다. 최상위에 없는 것(pnpm 의 하위 의존성)은
// 번들에서 찾을 수 없으므로 넣는다. npm 으로 설치한 코어도 넣는다. 밖에 두면 아래 DefinePlugin 의 값이
// 닿지 않아 운영에서도 개발용 경로(.ts 파일 탐색)로 실행된다.
function installedPackages() {
    const root = path.resolve(__dirname, 'node_modules');
    if (!fs.existsSync(root)) return new Set();
    const names = fs
        .readdirSync(root)
        .flatMap((name) =>
            name.startsWith('@')
                ? fs.readdirSync(path.join(root, name)).map((child) => `${name}/${child}`)
                : [name],
        );
    return new Set(names.filter((name) => name !== '@expressjs-kusto/core'));
}

function externalPackages() {
    const installed = installedPackages();
    return ({ request }, callback) => {
        const name = request
            .split('/')
            .slice(0, request.startsWith('@') ? 2 : 1)
            .join('/');
        if (installed.has(name)) callback(null, `commonjs ${request}`);
        else callback();
    };
}

// 빌드 시 번들에 정적으로 주입할 환경 변수 allowlist.
// 주의: 시크릿(DB URL, API 키 등)은 절대 여기에 추가하지 말 것 —
// 런타임에 EnvironmentLoader 가 .env 에서 읽으므로 번들에 박을 필요가 없다.
// process.env 전체를 DefinePlugin 에 넣으면 빌드 셸의 모든 시크릿이
// dist/server.js 에 평문으로 박히는 유출 사고가 발생한다.
// 값은 빌드하는 셸의 환경 변수에서만 온다(.env 파일은 읽지 않는다).
const BUILD_TIME_ENV_ALLOWLIST = [];

function getEnvironmentVariables() {
    const envVars = {};
    BUILD_TIME_ENV_ALLOWLIST.forEach((key) => {
        if (process.env[key] !== undefined) {
            envVars[`process.env.${key}`] = JSON.stringify(process.env[key]);
        }
    });
    return envVars;
}

module.exports = (env, argv) => {
    const mode = argv.mode || 'production';
    const _isProduction = mode === 'production';

    // 동적으로 환경 변수 생성 (allowlist 비어 있으면 {})
    const envVariables = getEnvironmentVariables();

    return {
        mode: mode,
        entry: {
            bundle: path.resolve(__dirname, './src/index.ts'),
        },
        output: {
            path: path.resolve(__dirname, 'dist'),
            filename: 'server.js',
        },
        module: {
            rules: [
                {
                    test: /\.ts$/,
                    use: {
                        loader: 'ts-loader',
                        options: {
                            configFile: 'tsconfig.webpack.json',
                            // 타입 검사는 build 스크립트의 `npm run typecheck`(tsc --noEmit)가 단독으로 수행.
                            // 여기서는 transpile 만 하여 전체 프로젝트 이중 타입체크(빌드 2배 시간)를 피한다.
                            transpileOnly: true,
                        },
                    },
                    exclude: /node_modules/,
                },
            ],
        },
        ignoreWarnings: [
            /Critical dependency: the request of a dependency is an expression/,
            /require function is used in a way in which dependencies cannot be statically extracted/,
        ],
        resolve: {
            extensions: ['.ts', '.js'], // .ts 파일을 인식할 수 있도록 확장자 추가
            alias: buildAliasesFromTsconfig(),
        },
        plugins: [
            new webpack.DefinePlugin({
                'process.env.NODE_ENV': JSON.stringify(mode),
                'process.env.WEBPACK_BUILD': JSON.stringify('true'),
                ...envVariables,
            }),
            {
                apply: (compiler) =>
                    compiler.hooks.afterEmit.tap('CopyAssets', () =>
                        copyAssets(compiler.context, compiler.outputPath),
                    ),
            },
        ],
        target: 'node',
        externalsPresets: {
            node: true,
        },
        externals: [externalPackages()],
    };
};
