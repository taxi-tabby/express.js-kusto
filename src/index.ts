// Module alias 등록 (다른 import보다 먼저 실행되어야 함)
import * as path from 'path';
import { registerModuleAliases } from '@expressjs-kusto/core/external/moduleAliases';

// dist/server.js(webpack) 와 src/index.ts(ts-node) 모두 루트의 직속 하위 폴더에 있다.
registerModuleAliases(path.resolve(__dirname, '..'));

// 로거는 import 되는 순간 LOG_* 와 NODE_ENV 를 읽는다 — .env 를 그보다 먼저 읽어야 한다.
import '@expressjs-kusto/core/lib/config/bootEnv';

// 이 프로젝트의 모듈·저장소 목록과 타입 — 코어보다 먼저, 켤 때마다 지금 소스에 맞춰 등록한다.
import '@expressjs-kusto/core/scripts/ensureGenerated';
import '../.kusto/generated';
// 번들에는 라우트·확장 파일이 따로 없으므로 `generate --build` 가 만든 목록을 함께 싣는다.
// eslint-disable-next-line @typescript-eslint/no-require-imports
if (process.env.WEBPACK_BUILD === 'true') require('../.kusto/build');

import { EnvironmentLoader } from '@expressjs-kusto/core/lib/config/environmentLoader';
import { Application, BootFailure, log } from '@expressjs-kusto/core';
import { resolveServerDefaults } from '@expressjs-kusto/core/bootstrap/Core';

EnvironmentLoader.load();

// 환경 정보 출력
log.Debug(`Environment: ${EnvironmentLoader.get('NODE_ENV', 'undefined')}`);
log.Debug(
    `Host: ${EnvironmentLoader.get('HOST', 'localhost')}:${EnvironmentLoader.get('PORT', '3000')}`,
);
log.Debug(`Production Mode: ${EnvironmentLoader.isProduction()}`);

// 애플리케이션 생성 및 설정
// port/host 의 env 기본값 해석은 Core 와 공유하는 resolveServerDefaults() 로 일원화한다.
// (EnvironmentLoader.load() 이후 호출하므로 .env 값이 반영된다 — 기존 동작과 동일)
const app = new Application({
    ...resolveServerDefaults(),
    routesPath: './src/app/routes',
    viewsPath: './src/app/views',
    viewEngine: 'ejs',
    // TRUST_PROXY 를 따른다 — 명시적으로 'false' 가 아니면 켠다(기존 단일 프록시 배포 호환).
    // 프록시 없이 직접 노출되는 호스트는 TRUST_PROXY=false 로 꺼야 요청자가 XFF 로 req.ip 를 고르지 못한다.
    // (Core 단독 기본값은 꺼짐 — TRUST_PROXY === 'true' 일 때만 켠다.)
    trustProxy: process.env.TRUST_PROXY !== 'false',
});

// 보안 헤더 설정
app.express.disable('x-powered-by');

/**
 * 처리 중인 요청과 확장의 일(소켓, 예약 작업, 작업 큐)을 마친 뒤 끝낸다. 종료 신호는 여기 한 곳에서만 받는다.
 * 처리기가 둘이면 먼저 끝난 쪽이 프로세스를 끝내 나머지가 잘린다. 정리할 것이 더 있으면 이 함수에 적는다.
 */
async function shutdown(): Promise<void> {
    let exitCode = 0;
    try {
        await app.shutdown();
    } catch (error) {
        exitCode = 1;
        log.Error('Shutdown failed', { error });
    }
    process.exit(exitCode);
}

let stoppingSince = 0;

/** npm 으로 켜면 Ctrl+C 한 번이 신호 두 번으로 온다. 1초가 지나 다시 누르면 기다리지 않고 끝낸다. */
function onStopSignal(signal: NodeJS.Signals): void {
    if (stoppingSince === 0) {
        stoppingSince = Date.now();
        void shutdown();
    } else if (signal === 'SIGINT' && Date.now() - stoppingSince > 1000) {
        process.exit(1);
    }
}

// 개발 중에는 신호를 받는 즉시 끝나 다시 시작한다.
if (!EnvironmentLoader.isDevelopment()) {
    process.on('SIGTERM', onStopSignal);
    process.on('SIGINT', onStopSignal);
}

// 애플리케이션 시작
app.start()
    .then(() => {
        log.Info('API Service started successfully!');
    })
    .catch((error: any) => {
        if (stoppingSince > 0) return; // 부팅 중에 종료 신호를 받았다. shutdown() 이 끝낸다.
        if (error instanceof BootFailure) {
            // Boot loaders (repository/module/middleware/route) collect every failed item, then refuse boot.
            log.Error('BOOT REFUSED', {
                failures: error.failures.map((f) => ({ stage: f.stage, name: f.name })),
            });
        }
        log.Error('Failed to start API Service', { error });
        // 외부로 보내는 로그가 있으면 보낸 뒤에 끝낸다.
        void log.drain().finally(() => process.exit(1));
    });
