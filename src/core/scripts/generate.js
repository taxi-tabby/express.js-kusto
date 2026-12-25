const { execFileSync } = require('child_process');
const path = require('path');
const { generateDatabaseTypes } = require('./generate-db-types');
const { generateInjectableTypes } = require('./generate-injectable-types');
const { generateRepositoryTypes } = require('./generate-repository-types');
const { replaceLegacyTypeFiles, writeBuildIndex, writeIndex } = require('./generatedOutput');

// 빌드 전용 스크립트
const buildScripts = ['generate-routes-map.js', 'generate-extensions-map.js', 'build-routes.js'];

/** `.kusto/generated/`(와 `build` 면 `.kusto/build/`)를 만든다. 하나라도 실패하면 던지고 `index.ts` 는 이전 그대로 둔다. */
function generateAll({ build = false } = {}) {
    console.log(`\n🚀 Generating framework types${build ? ' (build mode)' : ''}...\n`);

    const parts = [generateDatabaseTypes(), generateInjectableTypes(), generateRepositoryTypes()];
    if (build) {
        for (const script of buildScripts) {
            console.log(`📦 ${script}`);
            try {
                execFileSync(process.execPath, [path.join(__dirname, script)], {
                    stdio: 'inherit',
                });
            } catch {
                throw new Error(`Failed: ${script}`);
            }
        }
        writeBuildIndex();
    }
    writeIndex(parts);
    for (const file of replaceLegacyTypeFiles()) {
        console.log(`♻️ ${path.relative(process.cwd(), file)} now re-exports @core/register`);
    }

    console.log('\n✅ Generated .kusto/generated\n');
}

if (require.main === module) {
    try {
        generateAll({ build: process.argv.includes('--build') });
    } catch (error) {
        console.error(`❌ ${error.message}`);
        process.exit(1);
    }
}

module.exports = { generateAll };
