const fs = require('fs');
const path = require('path');
const { removeBuildMaps } = require('./generatedOutput');

// 빌드용 맵만 지우고, 개발 서버와 편집기가 쓰는 나머지 생성 파일은 남긴다.
removeBuildMaps();

// 0.2.x 가 빌드용 맵을 두던 곳
fs.rmSync(path.join(process.cwd(), 'src', 'core', 'tmp'), { recursive: true, force: true });
console.log('🧹 Cleaned build maps');
