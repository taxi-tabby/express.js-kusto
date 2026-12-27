import type { FieldSchema, ResponseBody, ResponseConfig } from '@core/index';
import { ExpressRouter } from '@lib/http/routing/expressRouter';

type Equal<X, Y> =
    (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

function _requestTypes() {
    new ExpressRouter().POST_VALIDATED(
        {
            body: {
                tags: { type: 'array', required: true, items: { type: 'string' } },
                scores: {
                    type: 'array',
                    required: true,
                    items: { type: 'number', required: false },
                },
                maybe: { type: 'array', items: { type: 'boolean' } },
                rows: {
                    type: 'array',
                    required: true,
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'number', required: true },
                            note: { type: 'string' },
                        },
                    },
                },
                anything: { type: 'array', required: true },
                // items 밖의 객체는 기존 코드가 깨지지 않게 any 로 둔다.
                address: { type: 'object', properties: { zip: { type: 'string' } } },
            },
        },
        { 200: {} },
        async (req) => {
            const body = req.validatedData.body;
            type _Tags = Expect<Equal<typeof body.tags, string[]>>;
            type _Scores = Expect<Equal<typeof body.scores, (number | null)[]>>;
            type _Maybe = Expect<Equal<typeof body.maybe, boolean[] | undefined>>;
            type _Id = Expect<Equal<(typeof body.rows)[number]['id'], number>>;
            type _Note = Expect<
                Equal<(typeof body.rows)[number]['note'], string | null | undefined>
            >;
            type _Any = Expect<Equal<typeof body.anything, any[]>>;
            type _Address = Expect<Equal<typeof body.address, any>>;
            // @ts-expect-error 선언하지 않은 필드
            void body.rows[0]?.missing;
        },
    );
}

const response = {
    200: {
        id: { type: 'string', required: true },
        count: { type: 'number', required: true },
        at: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        owner: { type: 'object', properties: { name: { type: 'string', required: true } } },
        page: { type: 'number', required: true, default: 1 },
    },
    204: {},
    404: { error: { type: 'string', required: true } },
    __skipImplementationCheck: [404],
} satisfies ResponseConfig;

type Ok = ResponseBody<typeof response, 200>;

const loose = { 200: { meta: { type: 'object' } } } satisfies ResponseConfig;
type Loose = ResponseBody<typeof loose, 200>;

const total: FieldSchema = { type: 'number', required: true };
const shared = { 200: { total } } satisfies ResponseConfig;

function _responseTypes(row: { id: bigint; count: number; at: Date | null }) {
    void ({ id: 'a', count: 1 } satisfies Ok);
    // BigInt 와 Date 는 검증 전에 문자열이 된다.
    void ({ ...row, tags: ['x'], owner: { name: 'n' } } satisfies Ok);
    void ([{ id: 'a', count: 1 }] satisfies Ok[]);
    void ({ error: 'NOPE' } satisfies ResponseBody<typeof response, 404>);
    void ({} satisfies ResponseBody<typeof response, 204>);

    // @ts-expect-error 기본값이 있어도 필수 필드의 null 은 500 이다
    void ({ id: 'a', count: 1, page: null } satisfies Ok);
    void ({ meta: row } satisfies Loose);
    // @ts-expect-error 배열은 object 가 아니다
    void ({ meta: [1] } satisfies Loose);
    // @ts-expect-error Date 는 문자열이 된다
    void ({ meta: new Date() } satisfies Loose);
    // 타입을 넓게 적은 필드는 무엇인지 알 수 없으므로 막지 않는다.
    void ({ total: 1 } satisfies ResponseBody<typeof shared, 200>);

    // @ts-expect-error 선언하지 않은 필드
    void ({ id: 'a', count: 1, extra: 1 } satisfies Ok);
    // @ts-expect-error 선언하지 않은 하위 필드
    void ({ id: 'a', count: 1, owner: { name: 'n', extra: 1 } } satisfies Ok);
    // @ts-expect-error 다른 타입
    void ({ id: 'a', count: '1' } satisfies Ok);
    // @ts-expect-error 필수 필드가 없다
    void ({ id: 'a' } satisfies Ok);
    // @ts-expect-error 필수 필드의 null 은 500 이다
    void ({ id: null, count: 1 } satisfies Ok);
    // @ts-expect-error 빈 스키마는 어떤 필드도 받지 않는다
    void ({ a: 1 } satisfies ResponseBody<typeof response, 204>);
    // @ts-expect-error 선언하지 않은 상태 코드
    type _Undeclared = ResponseBody<typeof response, 201>;
}

void response;
void loose;
void shared;
void _requestTypes;
void _responseTypes;
