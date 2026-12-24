import { createRequire } from 'module';

/**
 * 번들러가 보지 못하는 Node 의 진짜 `require`. 이 파일(번들 안에서는 `server.js`)의 위치를 기준으로 찾는다.
 *
 * 설치 여부가 프로젝트마다 다른 패키지와 빌드 뒤에 복사되는 파일은 이것으로 싣는다. `import('이름')` 은
 * 설치하지 않은 프로젝트의 타입 검사와 번들을 깨뜨리고, `import('이름' as string)` 은 webpack 이 빈
 * 컨텍스트로 바꿔 설치돼 있어도 번들에서 찾지 못한다.
 */
export const nodeRequire: NodeJS.Require = createRequire(__filename);
