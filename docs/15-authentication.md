# 인증 가이드

로그인, 라우트 보호, CRUD 의 행 소유권까지 이어지는 최소 구성입니다. 프레임워크는 인증을 기본 제공하지 않으므로 아래 파일을 프로젝트에 만들고 요구에 맞게 고치세요.

예제는 `default` DB 에 다음 모델이 있다고 가정합니다.

```prisma
model User {
  id           String @id @default(uuid())
  email        String @unique
  passwordHash String
  posts        Post[]
}

model Post {
  id       String @id @default(uuid())
  title    String
  authorId String
  author   User   @relation(fields: [authorId], references: [id])
}
```

## 1. 준비

```bash
npm install jsonwebtoken
npm install -D @types/jsonwebtoken
```

`.env` 에 32바이트 이상의 비밀값을 넣습니다. 아래 명령이 출력한 값을 쓰고, 환경마다 다르게 두고, 저장소에 커밋하지 마세요.

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

```
JWT_SECRET=<출력된 값>
```

## 2. 토큰 모듈

```typescript
// src/app/injectable/auth/jwt/export.module.ts
import jwt from 'jsonwebtoken';

const CLAIMS = { issuer: 'my-api', audience: 'my-api' };

export default class JwtService {
    private readonly secret: string;

    constructor() {
        const secret = process.env.JWT_SECRET ?? '';
        // 모듈 생성자가 던지면 부팅이 멈춘다. 약한 비밀값으로는 시작하지 않는다.
        if (Buffer.byteLength(secret) < 32) {
            throw new Error('JWT_SECRET must be at least 32 bytes');
        }
        this.secret = secret;
    }

    public issue(userId: string): string {
        return jwt.sign({}, this.secret, {
            ...CLAIMS,
            algorithm: 'HS256',
            subject: userId,
            expiresIn: '15m',
        });
    }

    /** `Authorization: Bearer <토큰>` 의 사용자 id. 없거나 유효하지 않으면 null. */
    public userIdFrom(authorization: string | undefined): string | null {
        const token = /^Bearer (\S+)$/i.exec(authorization ?? '')?.[1];
        if (!token) return null;
        try {
            const payload = jwt.verify(token, this.secret, { ...CLAIMS, algorithms: ['HS256'] });
            return typeof payload === 'object' && payload.sub ? payload.sub : null;
        } catch {
            return null;
        }
    }
}
```

- **`algorithms` 를 항상 지정하세요.** 토큰이 스스로 적은 알고리즘을 믿지 않습니다.
- **`jwt.decode()` 로 사용자를 정하지 마세요.** 서명을 검사하지 않습니다.
- 토큰에는 id 만 넣습니다. 역할을 넣으면 권한을 거둬도 만료될 때까지 남습니다. 역할은 요청할 때 DB 에서 읽으세요.

## 3. 비밀번호 모듈

추가 패키지 없이 Node 의 `scrypt` 를 씁니다.

```typescript
// src/app/injectable/auth/password.module.ts
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'crypto';

const COST: ScryptOptions = { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 };
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        scrypt(password, salt, KEY_LENGTH, COST, (error, key) =>
            error ? reject(error) : resolve(key),
        );
    });
}

export default class PasswordService {
    /** 없는 사용자일 때 대신 비교할 값. 어떤 비밀번호와도 맞지 않는다. */
    private readonly nobody = `${randomBytes(16).toString('hex')}:${randomBytes(KEY_LENGTH).toString('hex')}`;

    public async hash(password: string): Promise<string> {
        const salt = randomBytes(16);
        return `${salt.toString('hex')}:${(await derive(password, salt)).toString('hex')}`;
    }

    /** `stored` 가 없어도 같은 계산을 해, 응답 시간으로 가입 여부가 드러나지 않게 한다. */
    public async verify(password: string, stored: string | undefined): Promise<boolean> {
        const [salt = '', key = ''] = (stored ?? this.nobody).split(':');
        const expected = Buffer.from(key, 'hex');
        const actual = await derive(password, Buffer.from(salt, 'hex'));
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    }
}
```

계산 한 번에 메모리 128MB 를 씁니다. 그래서 로그인과 가입에는 5절의 요청 제한이 꼭 필요합니다.

## 4. 라우트 보호 미들웨어

```typescript
// src/app/injectable/auth/jwt/required.middleware.ts
import type { NextFunction, Request, Response } from 'express';
import { HttpRejection } from '@core/index';

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Express {
        interface Request {
            /** `authJwtRequired` 를 통과한 요청의 사용자 */
            user?: { id: string };
        }
    }
}

export default () => async (req: Request, _res: Response, next: NextFunction) => {
    const { injectable, db } = req.kusto;
    const id = injectable.authJwtExport.userIdFrom(req.headers.authorization);
    // 토큰이 유효해도 그사이 지워진 사용자일 수 있다.
    const user =
        id && (await db.getWrap('default').user.findUnique({ where: { id }, select: { id: true } }));
    if (!user) throw new HttpRejection(401, 'UNAUTHENTICATED', '로그인이 필요합니다');
    req.user = user;
    next();
};
```

- 거절은 `next()` 를 부르지 않고 던집니다. 토큰이 없을 때와 잘못됐을 때 모두 막히는지 꼭 확인하세요. 검증 오류를 잡아 `next()` 를 부르면 아무것도 보호하지 않습니다.
- 팩토리(`() => ...`)는 부팅 때 한 번만 실행됩니다. 사용자나 토큰을 팩토리 변수에 두면 다른 요청과 섞입니다.

파일을 추가했으면 `npm run generate` 를 실행합니다(`npm run dev` 는 자동).

## 5. 로그인

```typescript
// src/app/routes/auth/signin/route.ts
import { HttpRejection } from '@core/index';
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.POST_VALIDATED(
    {
        body: {
            email: { type: 'email', required: true },
            password: { type: 'string', required: true, maxLength: 128 },
        },
    },
    { 200: { accessToken: { type: 'string', required: true } } },
    async (req, _res, injected, _repo, db) => {
        const { email, password } = req.validatedData.body;
        const user = await db.getWrap('default').user.findUnique({ where: { email } });
        // 없는 사용자와 틀린 비밀번호는 같은 계산을 하고 같은 답을 받는다.
        const isValid = await injected.authPassword.verify(password, user?.passwordHash);
        if (!user || !isValid) {
            throw new HttpRejection(
                401,
                'INVALID_CREDENTIALS',
                '이메일 또는 비밀번호가 올바르지 않습니다',
            );
        }
        return { accessToken: injected.authJwtExport.issue(user.id) };
    },
);

export default router.build();
```

**요청 제한을 반드시 거세요.** 없으면 비밀번호를 무한히 시도할 수 있습니다. `npm install @expressjs-kusto/rate-limit` 로 확장을 설치하고 켭니다.

```typescript
// src/app/extensions/rateLimit.ts
/// <reference types="@expressjs-kusto/rate-limit/augment" />
import { rateLimit } from '@expressjs-kusto/rate-limit';

export default rateLimit({ defaults: { windowMs: 60_000 } });
```

그다음 위 라우트의 `router.POST_VALIDATED(...)` 를 감쌉니다.

```typescript
router.RATE_LIMIT({ max: 5, windowMs: 15 * 60_000 }, (r) => r.POST_VALIDATED(/* 위와 같음 */));
```

**`TRUST_PROXY` 도 함께 정하세요.** 제한은 클라이언트 주소로 셉니다. 프록시 없이 직접 여는 서버는 `false` 로 두지 않으면 클라이언트가 `X-Forwarded-For` 로 주소를 바꿔 가며 제한을 피합니다. 프록시 한 대 뒤라면 `true` 입니다. 그 밖의 구성은 [확장 문서](https://www.npmjs.com/package/@expressjs-kusto/rate-limit)를 보세요.

## 6. CRUD 보호

로그인만 확인하면 로그인한 누구나 남의 글을 고칠 수 있습니다. 행 소유권은 `scope` 로 정합니다.

```typescript
// src/app/routes/posts/route.ts
import type { Request } from 'express';
import { HttpRejection } from '@core/index';
import { ExpressRouter } from '@lib/http/routing/expressRouter';

function userIdOf(req: Request): string {
    // 미들웨어를 빠뜨린 라우트는 전체를 여는 대신 막힌다.
    if (!req.user) throw new HttpRejection(401, 'UNAUTHENTICATED', '로그인이 필요합니다');
    return req.user.id;
}

const router = new ExpressRouter();

router.WITH('authJwtRequired').CRUD('default', 'post', {
    only: ['index', 'show', 'create', 'update', 'destroy'],
    scope: (req) => ({ authorId: userIdOf(req) }),
    allowedAttributes: ['title'],
    serialize: { pick: ['title', 'authorId'] },
    hooks: {
        beforeCreate: ({ title }, req) => ({ title, authorId: userIdOf(req) }),
    },
});

export default router.build();
```

- `WITH()` 는 이 `CRUD()` 가 만드는 모든 라우트(`/atomic` 과 관계 라우트 포함)에 걸립니다.
- `scope` 밖의 행은 읽기와 쓰기 모두에서 없는 것과 같습니다(404).
- 소유자는 클라이언트가 보낸 값이 아니라 훅에서 정합니다.
- `serialize` 에 적은 필드만 나갑니다. 이 가이드의 `User` 를 `CRUD()` 로 열 때 `'all'` 로 적으면 `passwordHash` 가 나가므로 `{ pick: ['email'] }` 처럼 적으세요.
- 관계는 `allowedIncludes` 에 적어야 열리고, 내보낼 필드는 `serializeIncludes: { author: { pick: ['email'] } }` 처럼 고릅니다. 여기서도 `User` 에 `'all'` 을 쓰지 마세요.

## 7. 확인할 것

배포하기 전에 직접 요청해 보세요.

| 요청 | 기대 |
|------|------|
| 토큰 없이, 그리고 한 글자를 바꾼 토큰으로 `/posts` | 401 |
| 다른 사용자의 글을 조회·수정·삭제 | 404 |
| 없는 이메일과 틀린 비밀번호로 로그인 | 똑같은 401 |
| 로그인을 연속으로 여러 번 | 429 |

## 이 예제가 다루지 않는 것

- **로그아웃과 재발급**: 발급한 토큰은 만료(15분)까지 유효합니다. 더 길게 유지하려면 재발급 토큰을 DB 에 해시로 저장하고, 쓸 때마다 바꾸고, 로그아웃할 때 지우세요.
- **쿠키에 토큰 저장**: `HttpOnly`·`Secure`·`SameSite` 를 설정하고 CSRF 대책을 추가해야 합니다. 이 예제는 `Authorization` 헤더만 읽습니다.
- 이메일 인증, 비밀번호 재설정, 다중 인증.

---

## 📖 문서 네비게이션

**관련**: [🔌 의존성 주입 시스템](./04-injectable-system.md) · [🔄 CRUD 라우터](./06-crud-router.md)
