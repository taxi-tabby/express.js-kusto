import { DocumentationGenerator } from '@lib/devtools/documentation/documentationGenerator';
import {
    jsonApiBody,
    jsonApiCollectionResponse,
    jsonApiErrorResponse,
    jsonApiResponse,
} from '@lib/devtools/documentation/jsonApiHelpers';
import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { prismaManager } from '@lib/data/database/prismaManager';
import { snapshotEnv } from '@tests/_setup/env-fixture';

/** CRUD() 가 등록하는 문서와 같은 모양의 라우트를 실제 schema.prisma 원문과 함께 생성한다. */
describe('CRUD 라우트의 OpenAPI 계약', () => {
    let restoreEnv: () => void;
    let schemas: Record<string, any>;
    let paths: Record<string, any>;

    beforeEach(() => {
        restoreEnv = snapshotEnv();
        process.env.AUTO_DOCS = 'true';
        process.env.NODE_ENV = 'development';
        DocumentationGenerator.reset();
    });
    afterEach(() => {
        jest.restoreAllMocks();
        DocumentationGenerator.reset();
        restoreEnv();
    });

    const generate = (
        databases: Record<string, string>,
        routes: { path: string; database: string; model: string }[],
    ): void => {
        // 분석기는 DB 이름마다 하나를 재사용하므로 앞 테스트의 스키마가 남지 않게 새로 만든다.
        jest.spyOn(PrismaSchemaAnalyzer, 'getInstance').mockImplementation(
            (client, name) => new PrismaSchemaAnalyzer(client, name),
        );
        jest.spyOn(prismaManager, 'getAvailableDatabases').mockReturnValue(Object.keys(databases));
        jest.spyOn(prismaManager, 'getClientSync').mockImplementation(
            (name) => ({ _engineConfig: { inlineSchema: databases[name] } }) as any,
        );
        for (const { path, database, model } of routes) {
            const route = { path, contentType: 'jsonapi' as const };
            DocumentationGenerator.registerRoute({
                ...route,
                method: 'GET',
                responses: { 200: jsonApiCollectionResponse(model, database) },
            });
            DocumentationGenerator.registerRoute({
                ...route,
                method: 'POST',
                parameters: { body: jsonApiBody(model, 'create', database) },
                responses: {
                    201: jsonApiResponse(model, 201, database),
                    400: jsonApiErrorResponse(400),
                },
            });
            DocumentationGenerator.registerRoute({
                ...route,
                method: 'PATCH',
                parameters: { body: jsonApiBody(model, 'update', database) },
                responses: { 200: jsonApiResponse(model, 200, database) },
            });
        }
        // 실제로 나가는 것은 JSON 이다.
        const spec = JSON.parse(JSON.stringify(DocumentationGenerator.generateOpenAPISpec()));
        schemas = spec.components.schemas;
        paths = spec.paths;
        const refs = [...JSON.stringify(spec).matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]!);
        const missing = refs.filter(
            (ref) => !(ref.replace('#/components/schemas/', '') in schemas),
        );
        expect(missing).toEqual([]);
    };
    const resolve = (schema: any): any =>
        schema?.$ref ? schemas[schema.$ref.replace('#/components/schemas/', '')] : schema;
    const bodyData = (path: string, method: string): any =>
        paths[path][method].requestBody.content['application/vnd.api+json'].schema.properties.data;
    const requestAttributes = (path: string, method: string): any =>
        resolve(bodyData(path, method).properties.attributes);
    const responseAttributes = (path: string, method: string, status: number): any =>
        resolve(
            paths[path][method].responses[status].content['application/vnd.api+json'].schema
                .properties.data,
        ).properties.attributes;

    const BLOG = `
model User {
  id    String @id @default(uuid())
  email String
  posts Post[]
}
model Post {
  id       String  @id @default(uuid())
  title    String
  views    BigInt
  likes    BigInt?
  counts   BigInt[]
  meta     Json
  extra    Json?
  logs     Json[]
  authorId String
  author   User    @relation(fields: [authorId], references: [id])
  parentId String?
  parent   Post?   @relation("tree", fields: [parentId], references: [id])
  children Post[]  @relation("tree")
}
`;
    const blog = (): void =>
        generate({ main: BLOG }, [{ path: '/posts', database: 'main', model: 'post' }]);

    describe('쓰기 요청', () => {
        beforeEach(blog);

        it('update 는 서버가 요구하는 id 만 필수이고, 속성은 바꿀 것만 보내면 된다', () => {
            expect(bodyData('/posts', 'patch').required).toEqual(['id']);
            const attributes = requestAttributes('/posts', 'patch');
            expect(attributes.required).toBeUndefined();
            expect(Object.keys(attributes.properties)).toEqual(
                Object.keys(requestAttributes('/posts', 'post').properties),
            );
        });

        it('create 는 관계로 줄 수 있는 외래 키를 필수로 요구하지 않는다', () => {
            const { required, properties } = requestAttributes('/posts', 'post');
            expect(required).toEqual(['title', 'views', 'meta']);
            expect(properties).toHaveProperty('authorId');
        });

        it('응답에는 외래 키가 늘 들어 있으므로 필수로 적는다', () => {
            expect(responseAttributes('/posts', 'post', 201).required).toEqual([
                'title',
                'views',
                'meta',
                'authorId',
            ]);
        });

        it('create 는 attributes 없이 관계만 보내도 된다', () => {
            const like =
                'model Like {\n  id String @id @default(uuid())\n  userId String\n  user User @relation(fields: [userId], references: [id])\n}\nmodel User {\n  id String @id @default(uuid())\n  likes Like[]\n}\n';
            generate({ main: like }, [{ path: '/likes', database: 'main', model: 'like' }]);
            expect(requestAttributes('/likes', 'post').required).toBeUndefined();
            expect(bodyData('/likes', 'post').required).toEqual(['type']);
        });

        it('복합 키 모델은 관계로 연결할 수 없으므로 그 외래 키는 create 에서도 필수다', () => {
            const shop = `
model Region {
  country String
  code    String
  shops   Shop[]
  @@id([country, code])
}
model Owner {
  id    String @id @default(uuid())
  shops Shop[]
}
model Shop {
  id      String @id @default(uuid())
  name    String
  country String
  code    String
  region  Region @relation(fields: [country, code], references: [country, code])
  ownerId String
  owner   Owner  @relation(fields: [ownerId], references: [id])
}
`;
            generate({ main: shop }, [{ path: '/shops', database: 'main', model: 'shop' }]);
            expect(requestAttributes('/shops', 'post').required).toEqual([
                'name',
                'country',
                'code',
            ]);
        });

        it('이름이 비슷한 모델(PostUpdate)의 스키마와 겹치지 않는다', () => {
            const update = 'model PostUpdate {\n  id String @id\n  note String\n}\n';
            generate({ main: BLOG + update }, [
                { path: '/posts', database: 'main', model: 'post' },
                { path: '/updates', database: 'main', model: 'postUpdate' },
            ]);
            expect(requestAttributes('/posts', 'patch').properties).toHaveProperty('title');
            expect(requestAttributes('/updates', 'post').required).toEqual(['note']);
        });

        it('비울 수 있는 관계만 data: null 을 받는다', () => {
            const { properties } = resolve(bodyData('/posts', 'patch').properties.relationships);
            expect(properties.parent.properties.data.type).toEqual(['object', 'null']);
            expect(properties.author.properties.data.type).toBe('object');
            expect(properties.children.properties.data.type).toBe('array');
        });
    });

    describe('BigInt 와 Json', () => {
        beforeEach(blog);

        it('BigInt 는 응답에서 문자열이고, 요청은 정수도 받는다', () => {
            const request = requestAttributes('/posts', 'post').properties;
            const response = responseAttributes('/posts', 'post', 201).properties;
            expect(response.views).toEqual({ type: 'string', format: 'int64' });
            expect(response.likes).toEqual({ type: ['string', 'null'], format: 'int64' });
            expect(response.counts.items).toEqual({ type: 'string', format: 'int64' });
            expect(request.views).toEqual({ type: ['string', 'integer'], format: 'int64' });
            expect(request.likes).toEqual({
                type: ['string', 'integer', 'null'],
                format: 'int64',
            });
        });

        it('Json 은 배열이나 값도 담으므로 형식을 제한하지 않는다', () => {
            const { meta, extra, logs } = responseAttributes('/posts', 'post', 201).properties;
            expect(meta).toEqual({});
            expect(extra).toEqual({});
            expect(logs).toEqual({ type: 'array', items: {} });
        });
    });

    describe('여러 데이터베이스', () => {
        const MAIN = `
enum Role {
  ADMIN
  USER
}
model User {
  id    String @id @default(uuid())
  email String
  role  Role
}
model Post {
  id    String @id @default(uuid())
  title String
}
`;
        const ORDERS = `
enum Role {
  BUYER
  SELLER
}
model User {
  id         String @id @default(uuid())
  vendorCode String
  role       Role
}
`;

        it('이름이 같은 모델과 enum 은 각자 자기 데이터베이스의 것을 가리킨다', () => {
            generate({ main: MAIN, orders: ORDERS }, [
                { path: '/users', database: 'main', model: 'user' },
                { path: '/vendors', database: 'orders', model: 'User' },
            ]);
            for (const [path, fields, roles] of [
                ['/users', ['email', 'role'], ['ADMIN', 'USER']],
                ['/vendors', ['vendorCode', 'role'], ['BUYER', 'SELLER']],
            ] as const) {
                for (const attributes of [
                    requestAttributes(path, 'post'),
                    requestAttributes(path, 'patch'),
                    responseAttributes(path, 'post', 201),
                ]) {
                    expect(Object.keys(attributes.properties)).toEqual(fields);
                    expect(resolve(attributes.properties.role).enum).toEqual(roles);
                }
            }
        });

        it('한 데이터베이스에만 있는 이름은 그대로 둔다', () => {
            generate({ main: MAIN, orders: ORDERS }, [
                { path: '/posts', database: 'main', model: 'post' },
            ]);
            expect(schemas).toHaveProperty('Post');
            expect(schemas).toHaveProperty('PostAttributes');
            expect(schemas).toHaveProperty(['main.User']);
            expect(schemas).toHaveProperty(['orders.User']);
            expect(schemas).not.toHaveProperty('User');
        });

        it('한쪽의 모델 이름이 다른 쪽의 enum 이나 공용 스키마와 같아도 섞이지 않는다', () => {
            const model = (name: string) => `model ${name} {\n  id String @id\n  note String\n}\n`;
            generate({ main: MAIN, orders: model('Role') + model('JsonApiError') }, [
                { path: '/users', database: 'main', model: 'user' },
                { path: '/roles', database: 'orders', model: 'role' },
                { path: '/errors', database: 'orders', model: 'jsonApiError' },
            ]);
            const role = requestAttributes('/users', 'post').properties.role;
            expect(resolve(role).enum).toEqual(['ADMIN', 'USER']);
            expect(Object.keys(responseAttributes('/roles', 'post', 201).properties)).toEqual([
                'note',
            ]);
            expect(schemas.JsonApiError.properties).toHaveProperty('errors');
        });
    });
});
