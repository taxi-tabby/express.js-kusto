import type { FieldSchema, ResponseBody, ResponseConfig, Schema, ValidatedData } from '@core/index';
import { ExpressRouter } from '@lib/http/routing/expressRouter';

type Equal<X, Y> =
    (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

declare const names: string[];
declare const anything: any[];
enum Color {
    Red = 'red',
    Blue = 'blue',
}

const createUser = {
    name: { type: 'string', required: true },
    role: { type: 'string', enum: ['admin', 'user'], default: 'user' },
    color: { type: 'string', required: true, enum: Object.values(Color) },
    age: { type: 'number' },
} satisfies Schema;
type CreateUser = ValidatedData<typeof createUser>;
// 보내지 않은 선택 필드는 결과에 없으므로 빼고 만들 수 있다.
const _created: CreateUser = { name: 'kim', role: 'user', color: Color.Red };
type _Role = Expect<Equal<CreateUser['role'], 'admin' | 'user'>>;
type _Age = Expect<Equal<CreateUser['age'], number | undefined>>;
// TypeScript 는 enum 전체와 그 멤버의 합집합을 서로 대입할 수 있어도 같은 타입으로 보지 않는다.
type _Color = Expect<CreateUser['color'] extends Color ? true : false>;
type _ColorBack = Expect<Color extends CreateUser['color'] ? true : false>;
const frozen = { role: { type: 'string', required: true, enum: ['a', 'b'] } } as const;
type Frozen = ValidatedData<typeof frozen>;
type _Frozen = Expect<Equal<Frozen['role'], 'a' | 'b'>>;
// 스키마가 `as const` 여도 결과의 필드는 고칠 수 있다.
type _FrozenMutable = Expect<Equal<Pick<Frozen, 'role'>, { role: 'a' | 'b' }>>;

// 목록에 맞는 배열·객체 기본값은 타입을 넓히지 않고, `as const` 여도 결과는 고칠 수 있는 배열이다.
const defaults = {
    picks: { type: 'array', enum: ['a', 'b'], default: ['a'] },
    items: { type: 'array', items: { type: 'string', enum: ['a', 'b'] }, default: ['a'] },
    mode: {
        type: 'object',
        required: true,
        properties: { m: { type: 'string', enum: ['x', 'y'], required: true } },
        default: { m: 'x' },
    },
} satisfies Schema;
type Defaults = ValidatedData<typeof defaults>;
type _Picks = Expect<Equal<Defaults['picks'], ('a' | 'b')[]>>;
type _Items = Expect<Equal<Defaults['items'], ('a' | 'b')[]>>;
type _Mode = Expect<Equal<Defaults['mode'], { m: 'x' | 'y' }>>;
const constDefaults = {
    tags: { type: 'array', items: { type: 'string' }, default: [] },
    names: { type: 'array', items: { type: 'string' }, default: ['x'] },
    any: { type: 'array', default: [] },
} as const;
type ConstDefaults = ValidatedData<typeof constDefaults>;
type _Tags = Expect<Equal<ConstDefaults['tags'], string[]>>;
type _Names = Expect<Equal<ConstDefaults['names'], string[]>>;
type _AnyItems = Expect<Equal<ConstDefaults['any'], any[]>>;

function _generic<T extends Schema & { name: { type: 'string'; required: true } }>(
    body: T,
    key: keyof T,
) {
    new ExpressRouter().POST_VALIDATED({ body }, { 200: {} }, async (req) => {
        void req.validatedData.body[key];
        void req.validatedData.body.name;
    });
}

function _requestTypes() {
    // 따로 적은 스키마를 그대로 넘긴다.
    new ExpressRouter().POST_VALIDATED({ body: createUser }, { 200: {} }, async (req) => {
        const _body = req.validatedData.body;
        type _Body = Expect<Equal<typeof _body, ValidatedData<typeof createUser>>>;
    });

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
                address: {
                    type: 'object',
                    required: true,
                    properties: {
                        zip: { type: 'string', required: true },
                        geo: { type: 'object', properties: { lat: { type: 'number' } } },
                    },
                },
                meta: { type: 'object', required: true },
                // null 은 "비운다" 는 값으로 통과한다.
                place: { type: 'object', properties: { zip: { type: 'string', required: true } } },
                sort: { type: 'string', enum: ['asc', 'desc'], default: 'none' },
                sizes: { type: 'array', items: { type: 'number' }, default: [] },
                opts: {
                    type: 'object',
                    default: {},
                    properties: { size: { type: 'number', required: true } },
                },
                role: { type: 'string', required: true, enum: ['admin', 'user'] },
                level: { type: 'number', enum: [1, 2] },
                labels: { type: 'array', required: true, enum: ['a', 'b'] },
                kinds: {
                    type: 'array',
                    required: true,
                    items: { type: 'string', enum: ['x', 'y'] },
                },
                wide: { type: 'string', required: true, enum: names },
                loose: { type: 'string', required: true, enum: anything },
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
            type _Zip = Expect<Equal<typeof body.address.zip, string>>;
            type _Lat = Expect<
                Equal<
                    typeof body.address.geo,
                    { lat?: number | null | undefined } | null | undefined
                >
            >;
            type _Place = Expect<Equal<typeof body.place, { zip: string } | null | undefined>>;
            // 기본값은 검사하지 않고 넣으므로 목록에 없으면 타입에 더한다.
            type _Sort = Expect<Equal<typeof body.sort, 'asc' | 'desc' | 'none'>>;
            type _Sizes = Expect<Equal<typeof body.sizes, number[]>>;
            // @ts-expect-error 기본값 {} 에는 size 가 없다
            void body.opts.size;
            // 하위 필드를 적지 않은 객체는 무엇이 들었는지 알 수 없다.
            type _Meta = Expect<Equal<typeof body.meta, any>>;
            type _Role = Expect<Equal<typeof body.role, 'admin' | 'user'>>;
            type _Level = Expect<Equal<typeof body.level, 1 | 2 | undefined>>;
            type _Labels = Expect<Equal<typeof body.labels, ('a' | 'b')[]>>;
            type _Kinds = Expect<Equal<typeof body.kinds, ('x' | 'y')[]>>;
            type _Wide = Expect<Equal<typeof body.wide, string>>;
            type _Loose = Expect<Equal<typeof body.loose, string>>;
            // @ts-expect-error 선언하지 않은 하위 필드
            void body.address.missing;
            // @ts-expect-error 목록에 없는 값
            void (body.role === 'guest');
            body.role = 'user';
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
        state: { type: 'string', enum: ['open', 'closed'] },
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

    void ({ id: 'a', count: 1, state: 'open' } satisfies Ok);
    // @ts-expect-error 목록에 없는 값
    void ({ id: 'a', count: 1, state: 'gone' } satisfies Ok);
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
void createUser;
void defaults;
void constDefaults;
void _generic;
void frozen;
void loose;
void shared;
void _requestTypes;
void _responseTypes;
