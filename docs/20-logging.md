# 📝 로그 (Logging)

`log` 로 남긴 로그를 어디에 저장할지 환경변수로 고릅니다. 코드는 바꾸지 않습니다.

## 남길 곳 고르기: `LOG_OUTPUTS`

쉼표로 구분해 적습니다.

| 값 | 남기는 곳 |
|---|---|
| (비워 둠) | 콘솔과 파일, 그리고 확장이 더한 출력 모두 |
| `console` | 콘솔. 로그 파일과 폴더를 만들지 않음 |
| `file` | `LOG_DIR`(기본 `./logs`)의 파일 |
| `cloudwatch` 등 | 확장이나 `log.addOutput()` 이 더한 그 이름의 출력 |
| `none` | 남기지 않음 |

```bash
LOG_OUTPUTS=console               # 컨테이너: 플랫폼이 콘솔 출력을 모으는 경우
LOG_OUTPUTS=console,cloudwatch    # 콘솔에도 남기고 CloudWatch 로도 보냄
LOG_OUTPUTS=cloudwatch            # CloudWatch 에만
```

처리하지 않은 예외는 남길 곳이 하나도 없으면 stderr 에 나옵니다.

| 환경변수 | 기본값 | 설명 |
|---|---|---|
| `LOG_LEVEL` | 운영 `Info`, 테스트 `Error`, 그 외 `Debug` | 콘솔 레벨. `silent` 는 콘솔을 끔 |
| `LOG_FILE_LEVEL` | `Info` | 파일 레벨이자 외부 출력의 기본 레벨 |
| `LOG_DIR` | `./logs` | 파일을 둘 폴더 |
| `LOG_MAX_SIZE` / `LOG_MAX_FILES` | `20m` / `30d` | 파일 하나의 크기 / 보관 기간 |
| `LOG_REDACT` / `LOG_REDACT_KEYS` | 켜짐 / 없음 | 민감한 값 가리기 / 추가로 가릴 키 |

## AWS CloudWatch

[`@expressjs-kusto/cloudwatch`](https://github.com/taxi-tabby/express.js-kusto-ext-cloudwatch) 확장을 설치합니다.

```bash
npm install @expressjs-kusto/cloudwatch
```

```typescript
// src/app/extensions/cloudwatch.ts
import { cloudwatch } from '@expressjs-kusto/cloudwatch';

export default cloudwatch({
    group: process.env.CLOUDWATCH_LOG_GROUP,
    retentionDays: 30,
});
```

확장을 켠 프로젝트에서 `LOG_OUTPUTS` 를 비워 두면 개발 중의 로그도 보냅니다. 개발용 `.env` 에는 `LOG_OUTPUTS=console,file` 을 적으세요. 고르지 않으면 AWS 설정도 필요 없습니다.

## 다른 곳으로 보내기: `log.addOutput()`

보내는 함수 하나만 쓰면 됩니다. 모으기, 재시도, 종료할 때 마저 보내기는 코어가 합니다.

```typescript
// src/app/extensions/logCollector.ts
import { defineExtension } from '@core/index';

export default defineExtension({
    name: 'log-collector',
    onInit({ log }) {
        log.addOutput({
            name: 'collector', // LOG_OUTPUTS 에 적는 이름
            async send(entries, signal) {
                const res = await fetch('https://logs.example.com/ingest', {
                    method: 'POST',
                    body: entries.map(({ line }) => line).join('\n'),
                    signal,
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
            },
        });
    },
});
```

- `entries` 의 항목은 `{ time, level, line }` 입니다. `line` 은 개발 중에도 민감한 값을 가린 한 줄짜리 JSON 입니다.
- `send` 가 거부하면 간격을 늘려 가며(최대 30초) 같은 묶음을 다시 보냅니다. 응답만 실패했다면 같은 로그가 두 번 갈 수 있습니다. 다시 보내도 소용없는 오류에는 `retryable: false` 속성을 달아 던지세요. 그 묶음만 버립니다.
- `send` 안에서 `log` 를 쓰지 마세요. 그 로그도 다시 보내게 됩니다.
- 연결에 필요한 설정을 먼저 확인하려면 `log.isOutputSelected(name)` 으로 쓰이는 출력인지 보세요.
- 선택 옵션: `level`, `intervalMs`(1000), `maxEntries`(1000), `maxBytes`(1MB), `maxEntryBytes`(256KB, 넘는 줄은 잘라서 JSON 이 아니게 됨), `maxQueuedBytes`(16MB, 넘으면 오래된 것부터 버림), `sendTimeoutMs`(30000), `retryMs`(1000), `entryOverheadBytes`(0).
- 고르지 않은 출력이면 더하지 않고 `false` 를 돌려줍니다.

## 요청마다 ID 붙이기

한 요청이 남긴 로그를 모아 보려면 확장 하나를 추가합니다. 핸들러와 모듈의 `log` 호출은 고치지 않아도 됩니다.

```typescript
// src/app/extensions/requestId.ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { defineExtension } from '@core/index';

const requestId = new AsyncLocalStorage<string>();

export default defineExtension({
    name: 'request-id',
    onInit({ registerMiddleware, log }) {
        registerMiddleware((req, res, next) => {
            const given = req.get('x-request-id');
            // 요청자가 정하는 값이므로 길이와 글자를 제한한다
            const id = given && /^[\w-]{1,64}$/.test(given) ? given : randomUUID();
            res.setHeader('x-request-id', id);
            requestId.run(id, next);
        });

        let base = log.defaultMeta; // 이미 붙이던 메타는 유지한다
        Object.defineProperty(log, 'defaultMeta', {
            configurable: true,
            get: () => {
                const id = requestId.getStore();
                return id ? { ...base, requestId: id } : base;
            },
            set: (meta: typeof base) => {
                base = meta;
            },
        });
    },
});
```

- 요청 로그 줄에도 붙습니다. 클라이언트가 중간에 끊은 요청(`aborted`)도 같습니다.
- 받은 `x-request-id` 는 요청자가 고른 값이라 겹칠 수 있습니다. 로그를 찾는 데만 쓰고 인증이나 중복 검사에는 쓰지 마세요. 앞단 프록시가 ID 를 주지 않는다면 `given` 을 빼고 항상 새로 만드세요.
- 요청 밖의 로그(부팅, 예약 작업)에는 `requestId` 가 없습니다.

## 로그가 사라지지 않게 하려면

- **부팅 로그:** 외부 출력이 연결되기 전의 로그는 `LOG_FILE_LEVEL` 까지 모아 두었다가 보냅니다(최대 1만 줄, 30초). 고른 출력이 연결되지 않으면 stderr 로 알리고, 다른 출력이 없으면 콘솔에 씁니다.
- **종료:** `app.shutdown()` 과 `app.stop()` 이 남은 로그를 최대 5초 동안 보냅니다. 0.7.0 부터 새 프로젝트는 종료 신호를 받으면 `app.shutdown()` 을 부릅니다. 전에 만든 프로젝트에는 **종료 처리기를 추가하세요.** 없으면 마지막 1초쯤의 로그가 사라집니다. 처리기는 [종료](./01-core-architecture.md#서버-수명-keep-alive-와-종료-드레인)에 있습니다. 둘 다 쓰지 않는 스크립트가 `process.exit()` 를 부른다면 먼저 `await log.drain()` 을 부르세요. 할 일이 끝나 저절로 끝나는 스크립트는 알아서 보냅니다.
- **보내지 못하고 끝나면:** 로그를 stderr 에 남깁니다. 콘솔이나 파일에도 쓴 로그는 개수만 알립니다.
- **보내는 데 실패하면:** `[logger]` 로 시작하는 줄로 stderr 에 알립니다.
