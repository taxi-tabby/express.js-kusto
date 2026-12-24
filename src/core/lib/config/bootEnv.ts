/**
 * 부수효과 모듈: import 하는 순간 `.env` 파일을 읽는다.
 *
 * 로거(`@ext/winston`)는 로드될 때 `LOG_*` 와 `NODE_ENV` 로 설정을 정한다. 진입점은 로거를
 * 끌어오는 어떤 모듈보다 이 파일을 먼저 import 해야 한다. 함수 호출이 아니라 import 여야 하는
 * 이유: 번들러와 ESM 은 import 를 문장보다 먼저 실행한다.
 */
import { loadEnvFiles } from '@lib/config/envFiles';

// webpack 은 `process.env.NODE_ENV` 를 빌드 모드 값으로 바꿔 넣지만 `env.NODE_ENV` 같은 동적
// 읽기는 그대로 둔다. NODE_ENV 없이 `node dist/server.js` 를 띄우면 둘이 어긋나 `.env.dev` 를
// 읽고 개발용 엔드포인트를 열게 되므로, 번들에서는 빌드 값을 실제 환경변수로 채워 맞춘다.
if (process.env.WEBPACK_BUILD === 'true') {
    const buildMode = process.env.NODE_ENV;
    const env = process.env;
    if (!env.NODE_ENV && buildMode) env.NODE_ENV = buildMode;
}

loadEnvFiles();
