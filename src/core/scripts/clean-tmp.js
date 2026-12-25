const fs = require('fs');
const path = require('path');
const { BUILD_DIR, outputPath } = require('./generatedOutput');

// 빌드용 맵만 지우고, 개발 서버와 편집기가 쓰는 `.kusto/generated` 는 남긴다.
fs.rmSync(outputPath(BUILD_DIR), { recursive: true, force: true });

// 0.2.x 가 빌드용 맵을 두던 곳
fs.rmSync(path.join(process.cwd(), 'src', 'core', 'tmp'), { recursive: true, force: true });
console.log('🧹 Cleaned build maps');
