import { bundle, cleanUp, run } from './_bundle';

/**
 * 소스를 직접 돌리는 테스트로는 드러나지 않는 것:
 * DefinePlugin 은 `process.env.NODE_ENV` 를 빌드 값으로 바꾸지만 인자로 받은 `env.NODE_ENV` 는
 * 그대로 두어, 같은 번들 안에서 두 읽기가 다른 환경을 가리킬 수 있다.
 */
const ENVIRONMENT_PROBE = {
    'main.js': `
        require('@lib/config/bootEnv');
        const { isDevelopmentEnvironment } = require('@lib/config/environmentLoader');
        console.log(isDevelopmentEnvironment() + ' ' + process.env.WHICH);
    `,
};

afterAll(cleanUp);

describe('번들의 환경 판정', () => {
    let production: string;
    let development: string;
    beforeAll(async () => {
        [production, development] = await Promise.all([
            bundle('production', 'production', ENVIRONMENT_PROBE),
            bundle('development', 'development', ENVIRONMENT_PROBE),
        ]);
    }, 60000);

    it('운영 번들은 .env 에 development 가 적혀 있어도 운영이다', () => {
        expect(run(production, 'NODE_ENV=development\n')).toBe('false prod');
        expect(run(production, '')).toBe('false prod');
    });

    it('운영 번들은 셸이 NODE_ENV=development 를 줘도 개발용 기능을 열지 않는다', () => {
        expect(run(production, '', 'development')).toMatch(/^false /);
    });

    it('개발 번들은 실행 환경이 development 일 때만 개발이다', () => {
        expect(run(development, '')).toBe('true dev');
        expect(run(development, 'NODE_ENV=production\n')).toBe('false prod');
        expect(run(development, '', 'production')).toBe('false prod');
    });
});

it('기본값이 있는 매개변수에 넘긴 지역 변수가 다른 값으로 바뀌지 않는다 (webpack 5.114.0)', async () => {
    const file = await bundle('scope', 'production', {
        'server.js': `
            module.exports = function (exports, dependency) {
                exports.make = make;
                const text = dependency;
                function make({ option }) {
                    function respond(req, res) { let body; send(res, 200, body, option); }
                    return function handler(req, res) { respond(req, res); };
                }
                function send(res, status, body = \`\${text}\\n\`) { res.end(body); }
            };
        `,
        'main.js': `
            const api = {};
            require('./server')(api, 'RIGHT');
            api.make({})({}, { end: (body) => console.log(String(body).trim()) });
        `,
    });
    expect(run(file, '')).toBe('RIGHT');
}, 60000);
