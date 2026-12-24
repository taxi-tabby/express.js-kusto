/**
 * 부수효과 모듈: import 하는 순간 `.env` 파일을 읽는다.
 *
 * 로거(`@ext/winston`)는 로드될 때 `LOG_*` 와 `NODE_ENV` 로 설정을 정한다. 진입점은 로거를
 * 끌어오는 어떤 모듈보다 이 파일을 먼저 import 해야 한다. 함수 호출이 아니라 import 여야 하는
 * 이유: 번들러와 ESM 은 import 를 문장보다 먼저 실행한다.
 */
import { loadEnvFiles } from '@lib/config/envFiles';

// webpack 은 `process.env.NODE_ENV` 를 빌드 모드 값으로 바꿔 넣지만 인자로 받은 `env.NODE_ENV` 는
// 그대로 둔다. 둘이 어긋나지 않게 빌드 값을 넘긴다. 여기서 `const env = process.env` 로 받아 쓰면
// webpack 이 그 별칭까지 따라가 `env.NODE_ENV` 도 바꿔 버리므로, 채우는 일은 `loadEnvFiles` 가 한다.
loadEnvFiles({
    bundledNodeEnv: process.env.WEBPACK_BUILD === 'true' ? process.env.NODE_ENV : undefined,
});
