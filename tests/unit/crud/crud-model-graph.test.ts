import { buildFieldTypeMapFromSchema } from '@lib/data/database/fieldTypeMap';
import { prismaManager } from '@lib/data/database/prismaManager';
import { CrudFieldPolicy, type CrudFieldPolicyOptions } from '@lib/crud/crudFieldPolicy';
import { CrudModelGraph } from '@lib/crud/crudModelGraph';
import { PrismaQueryBuilder } from '@lib/crud/crudHelpers';
import { CrudRuntime } from '@lib/crud/crudRuntime';
import { prepareCreate, prepareRelationChange, prepareUpdate } from '@lib/crud/crudWrites';

// 통합 테스트의 sqlite 스키마에는 Int/BigInt/Uuid 키와 목록·Json 필드가 없어 여기서 확인한다.
const SCHEMA = `
datasource db {
  provider = "postgresql"
}

model Order {
  id     BigInt  @id @default(autoincrement())
  total  Decimal
  paid   Boolean
  notes  String[]
  meta   Json?
  items  Item[]
  buyer  Buyer   @relation(fields: [buyerId], references: [id])
  buyerId String @db.Uuid
}

model Item {
  id      Int   @id
  qty     Int
  orderId BigInt
  order   Order @relation(fields: [orderId], references: [id])
}

model Buyer {
  id     String  @id @db.Uuid
  secret String
  orders Order[]
}

model Node {
  id       Int    @id
  tenant   Int
  parentId Int?
  parent   Node?  @relation("tree", fields: [parentId], references: [id])
  children Node[] @relation("tree")
}

model Area {
  id         Int    @id
  tenant     Int    @default(1)
  code       Int
  parentCode Int?
  parent     Area?  @relation("nest", fields: [tenant, parentCode], references: [tenant, code])
  inner      Area[] @relation("nest")

  @@unique([tenant, code])
}
`;
const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

beforeAll(() => {
    jest.spyOn(prismaManager, 'getFieldTypeMap').mockImplementation(
        (_db: any, model: any) => buildFieldTypeMapFromSchema(SCHEMA, model) as any,
    );
});
afterAll(() => jest.restoreAllMocks());

const OPEN = { allowedIncludes: 'all', allowedAttributes: 'all' } as const;
const runtime = (model: string, options = {}) =>
    new CrudRuntime('default', {}, model, { ...OPEN, ...options });
const query = (value: Record<string, unknown>) => ({ query: value }) as any;

describe('CrudRuntime.parseId — 스키마 타입으로 읽는다', () => {
    it.each([
        ['item', '12', 12],
        ['order', '9007199254740993', 9007199254740993n],
        ['buyer', UUID, UUID],
    ])('%s 의 %s', (model, raw, expected) => {
        expect(runtime(model).parseId(raw)).toBe(expected);
    });

    it.each([
        ['item', '12abc'],
        ['item', '1e3'],
        ['order', 'x'],
        ['buyer', '42'],
        ['item', ' '],
    ])('%s 의 잘못된 값 "%s" 는 400', (model, raw) => {
        expect(() => runtime(model).parseId(raw)).toThrow(
            expect.objectContaining({ statusCode: 400 }),
        );
    });
});

describe('필터 값은 필드 타입으로만 변환한다', () => {
    const parse = (expression: string, value: string) =>
        runtime('order').parseQuery(query({ filter: { [expression]: value } })).filter;

    it('Decimal 은 자릿수를 지키고 Boolean · BigInt 는 제 타입이 된다', () => {
        expect(parse('total_eq', '0.10000000000000000001')).toEqual({
            total: { eq: '0.10000000000000000001' },
        });
        expect(parse('paid', 'true')).toEqual({ paid: { eq: true } });
        expect(parse('id_in', '1,2')).toEqual({ id: { in: [1n, 2n] } });
    });

    it.each([
        ['total_gt', 'abc'],
        ['paid_eq', '1'],
        ['id_in', '1,x'],
        ['buyerId_eq', '42'],
    ])('%s=%s 는 400', (expression, value) => {
        expect(() => parse(expression, value)).toThrow(
            expect.objectContaining({ statusCode: 400 }),
        );
    });

    it('Json 값은 Prisma 연산자로 해석되지 않게 equals 로 감싼다', () => {
        const rt = runtime('order');
        const { filter } = rt.parseQuery(query({ filter: { meta_eq: '{"path":["a"]}' } }));
        const { where } = PrismaQueryBuilder.buildFindManyOptions({ filter }, null, {
            graph: rt.graph,
            modelName: 'order',
        });
        expect(where).toEqual({ meta: { equals: { path: ['a'] } } });
    });
});

describe('CrudModelGraph', () => {
    const graph = new CrudModelGraph('default');

    it('외래 키를 가진 쪽에서만 자식 외래 키를 찾는다', () => {
        expect(graph.childForeignKey('order', 'items')).toEqual({
            field: 'orderId',
            references: 'id',
        });
        expect(graph.childForeignKey('order', 'buyer')).toBeUndefined();
    });

    it('관계 경로의 대상 모델을 따라간다', () => {
        expect(graph.relationTarget('item', 'order.buyer')).toBe('Buyer');
        expect(graph.relationTarget('item', 'order.total')).toBeUndefined();
    });
});

describe('CrudFieldPolicy', () => {
    const enforce =
        (params: object, options: CrudFieldPolicyOptions = {}) =>
        () =>
            new CrudFieldPolicy(new CrudModelGraph('default'), 'order', 'id', {
                ...OPEN,
                ...options,
            }).enforce(params as any);
    const filter = (path: string) => ({ filter: { [path]: { eq: 'x' } } });

    it('다른 경로에서 감춘 필드도 같은 모델이면 조건으로 쓸 수 없다', () => {
        const options = { serializeIncludes: { buyer: { omit: ['secret'] } } } as any;
        expect(enforce(filter('buyer.secret'), options)).toThrow(/not allowed/);
        expect(enforce(filter('items.order.buyer.secret'), options)).toThrow(/not allowed/);
        expect(enforce(filter('buyer.id'), options)).not.toThrow();
    });

    it('감춘 필드와 없는 필드를 같은 문장으로 거부한다', () => {
        const message = (path: string) => {
            try {
                enforce(filter(path), { serialize: { omit: ['total'] } as any })();
            } catch (error) {
                return (error as Error).message.replace(path, 'X');
            }
            return undefined;
        };
        expect(message('total')).toBeDefined();
        expect(message('total')).toBe(message('nothing'));
    });

    it('함수형 serializer 는 allowedFilters 를 요구하고, 적은 목록만 통과시킨다', () => {
        const serialize = (row: any) => row;
        expect(enforce(filter('paid'), { serialize })).toThrow(/allowedFilters/);
        expect(enforce(filter('paid'), { serialize, allowedFilters: ['paid'] })).not.toThrow();
        expect(enforce(filter('total'), { serialize, allowedFilters: ['paid'] })).toThrow();
    });

    it.each(['notes', 'meta', 'items.qty', 'buyer'])('%s 로는 정렬할 수 없다', (field) => {
        expect(enforce({ sort: [{ field, direction: 'asc' }] })).toThrow(/Sorting/);
    });
});

describe('스키마를 읽지 못했을 때의 정책', () => {
    const enforce = (params: object, options: CrudFieldPolicyOptions) => () => {
        const graph = new CrudModelGraph('default');
        jest.spyOn(graph, 'fields').mockReturnValue(undefined);
        new CrudFieldPolicy(graph, 'post', 'id', options).enforce(params as any);
    };
    const options = { ...OPEN, serializeIncludes: { author: { omit: ['password'] } } } as any;

    it('serializer 가 있으면 항목이 적힌 관계 경로만 연다', () => {
        expect(enforce({ include: ['author'] }, options)).not.toThrow();
        expect(enforce({ include: ['comments.author'] }, options)).toThrow(/not allowed/);
        const filter = { 'comments.author.password': { start: 'a' } };
        expect(enforce({ filter }, options)).toThrow(/not allowed/);
    });

    it("감추는 항목이 있으면 'all' 로 연 관계를 믿지 않는다 — 같은 모델로 돌아와도 알 수 없다", () => {
        const pick = { pick: ['title', 'author'] };
        const include = ['author.posts'];
        const all = { ...OPEN, serialize: pick, serializeIncludes: 'all' } as const;
        expect(enforce({ include }, all)).toThrow(/not allowed/);
        expect(enforce({ select: ['title', 'author'] }, all)).toThrow(/cannot be selected/);
        const byPath = (choice: any) =>
            ({ ...OPEN, serialize: pick, serializeIncludes: choice }) as CrudFieldPolicyOptions;
        const kept = { author: { pick: ['name', 'posts'] } };
        expect(enforce({ include }, byPath({ ...kept, 'author.posts': 'all' }))).toThrow(
            /not allowed/,
        );
        expect(enforce({ include }, byPath({ ...kept, 'author.posts': pick }))).not.toThrow();

        // 언제나 싣는 관계는 요청할 때 막을 수 없으므로 부팅에서 막는다.
        const graph = new CrudModelGraph('default');
        jest.spyOn(graph, 'fields').mockReturnValue(undefined);
        const unchosen = (options: CrudFieldPolicyOptions) =>
            new CrudFieldPolicy(graph, 'post', 'id', options).unchosenRelations();
        const options = { defaultIncludes: ['author'], serializeIncludes: 'all' as const };
        expect(unchosen({ ...options, serialize: pick })).toEqual(['author']);
        expect(unchosen({ ...options, serialize: 'all' })).toEqual([]);
    });

    it("serializeIncludes 가 'all' 일 때만 적지 않은 관계도 연다", () => {
        const all = { ...OPEN, serializeIncludes: 'all' } as const;
        expect(enforce({ include: ['comments.author'] }, all)).not.toThrow();
        expect(enforce({ include: ['comments.author'] }, OPEN)).toThrow(/not allowed/);
        expect(enforce({ include: ['comments.author'] }, { ...OPEN, serialize: 'all' })).toThrow(
            /not allowed/,
        );
        expect(enforce({ include: ['comments.author'] }, {})).toThrow(/not allowed/);
        expect(enforce({ select: ['title', 'author'] }, {})).toThrow(/cannot be selected/);
        // 관계인지 알 수 없는 이름으로 고르지 않은 관계를 부르지 못한다.
        expect(enforce({ select: ['title', 'author'] }, OPEN)).toThrow(/cannot be selected/);
        expect(enforce({ select: ['title', 'author'] }, all)).not.toThrow();
    });
});

describe('자기 참조 관계와 scope', () => {
    const node = (counts: number[]) => ({
        count: jest.fn(async () => counts.shift()),
        findFirst: jest.fn(async () => ({ id: 1 })),
        findMany: jest.fn(async () => [{ id: 2 }]),
    });
    const build = (model: object) =>
        new CrudRuntime('default', { node: model }, 'node', {
            ...OPEN,
            scope: () => ({ tenant: 1 }),
        });
    const req = {
        params: { id: '1' },
        query: {},
        body: { data: { type: 'node', id: '9' } },
    } as any;

    it('범위 밖의 행을 부모로 이을 수 없다', async () => {
        await expect(
            prepareRelationChange(build(node([0])), req, 'parent', 'replace'),
        ).rejects.toMatchObject({ statusCode: 422 });
        await expect(
            prepareRelationChange(build(node([1])), { ...req }, 'parent', 'replace'),
        ).resolves.toBeDefined();
    });

    describe('복합 외래 키의 일부만 보냈을 때의 외래 키 위반', () => {
        const violation = Object.assign(new Error('fk'), { code: 'P2003' });
        /** 저장된 행은 `{ id: 1, tenant: 7, parentCode: null }`, 범위 안의 부모는 `{ tenant: 7, code: 5 }` 뿐인 모델 */
        const areas = () =>
            new CrudRuntime(
                'default',
                {
                    area: {
                        findFirst: jest.fn(async ({ where }: any) => {
                            const target = where.AND?.[0];
                            if (where.id === 1) return { id: 1, tenant: 7, parentCode: null };
                            return target?.tenant === 7 && target.code === 5 ? { id: 2 } : null;
                        }),
                    },
                },
                'area',
                { ...OPEN, scope: () => ({ tenant: 7 }) },
            );
        const request = (attributes: object, id?: string) =>
            ({
                params: { id },
                query: {},
                body: { data: { type: 'area', ...(id && { id }), attributes } },
            }) as any;

        /** 트랜잭션 안에서 `row` 인 행의 저장이 외래 키 위반으로 실패했을 때 답할 오류 */
        const failure = async (attributes: object, row: object) => {
            const write = await prepareUpdate(areas(), request(attributes, '1'));
            const tx = {
                area: {
                    findFirst: async (query: any) =>
                        query.where.id === 1 ? row : areas().model.findFirst(query),
                    update: async () => {
                        throw violation;
                    },
                },
            };
            return write.explain(await write.execute(tx).catch((error) => error));
        };

        it('update 는 나머지 키를 저장된 행에서 채워 판단한다', async () => {
            const row = { id: 1, tenant: 7 };
            expect(await failure({ parentCode: 9 }, row)).toMatchObject({ statusCode: 422 });
            expect(await failure({ parentCode: 5 }, row)).toBe(violation);
            expect(await failure({ parentCode: null }, row)).toBe(violation);
        });

        it('atomic 의 앞선 작업이 바꾼 값으로 판단한다 (되돌려진 뒤의 값이 아니라)', async () => {
            // 되돌려진 행에는 parentCode 가 없지만, 저장하던 때에는 앞선 작업이 9 로 바꿔 두었다.
            const row = { id: 1, tenant: 8, parentCode: 9 };
            expect(await failure({ tenant: 7 }, row)).toMatchObject({ statusCode: 422 });
        });

        it('create 에서 키를 다 알 수 없으면 원래 오류를 드러내지 않는다', async () => {
            const write = await prepareCreate(areas(), request({ code: 1, parentCode: 9 }));
            const create = async () => {
                throw violation;
            };
            const error = await write.execute({ area: { create } }).catch((thrown) => thrown);
            expect(error).toBe(violation);
            expect(await write.explain(error)).toMatchObject({ statusCode: 422 });
        });
    });

    it('단일 관계로 불러온 범위 밖의 행은 null 이 된다', async () => {
        const rows = [
            { id: 1, parent: { id: 2 } },
            { id: 3, parent: { id: 9, parent: { id: 2 } } },
        ];
        await build(node([])).hideOutOfScope({ ...req }, rows);
        expect(rows).toEqual([
            { id: 1, parent: { id: 2 } },
            { id: 3, parent: null },
        ]);
    });

    it('루트로 돌아오는 관계로는 정렬할 수 없다', () => {
        expect(() => build(node([])).parseQuery(query({ sort: 'parent.tenant' }))).toThrow(
            /Sorting/,
        );
    });
});
