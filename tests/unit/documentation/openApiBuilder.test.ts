import { multipartBody } from '@lib/devtools/documentation/multipartBody';
import { buildOpenApiDocument } from '@lib/devtools/documentation/openApiBuilder';
import { snapshotEnv } from '@tests/_setup/env-fixture';

describe('openApiBuilder', () => {
    let restoreEnv: () => void;
    beforeEach(() => {
        restoreEnv = snapshotEnv();
        delete process.env.OPENAPI_TITLE;
        delete process.env.OPENAPI_VERSION;
        delete process.env.OPENAPI_DESC;
        delete process.env.OPENAPI_SERVERS;
    });
    afterEach(() => restoreEnv());

    describe('buildOpenApiDocument', () => {
        it('routes 가 비어 있을 때 openapi 3.1.0 의 빈 paths document 를 반환한다', () => {
            const doc = buildOpenApiDocument({
                routes: [],
                schemas: {},
                env: process.env,
                packageJson: { name: 'test-api', version: '1.0.0' },
            });
            expect(doc.openapi).toBe('3.1.0');
            expect(doc.info.title).toBe('test-api');
            expect(doc.paths).toEqual({});
            expect(doc.components?.schemas).toEqual({});
        });

        it('responseConfig 의 설정 수준 메타 키(__skipImplementationCheck)는 응답으로 문서화되지 않는다', () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/users',
                        responses: {
                            200: { data: { type: 'array', required: true } },
                            409: { reason: { type: 'string', required: true } },
                            __skipImplementationCheck: [409],
                        } as any,
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'test-api', version: '1.0.0' },
            });
            expect(Object.keys(doc.paths['/users']?.get?.responses ?? {}).sort()).toEqual([
                '200',
                '409',
            ]);
        });

        it('GET /users 라우트 1개일 때 paths 에 등록된다', () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/users',
                        summary: 'List users',
                        responses: { 200: { data: { type: 'array', required: true } } },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'test-api', version: '1.0.0' },
            });
            expect(doc.paths['/users']).toBeDefined();
            expect(doc.paths['/users'].get?.summary).toBe('List users');
        });

        it('한 라우트의 잘못된 응답 스키마가 전체 스펙을 죽이지 않고 해당 라우트만 건너뛴다', () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/ok',
                        summary: 'OK',
                        responses: { 200: { data: { type: 'string', required: true } } },
                    },
                    // 잘못된 응답: { description } 은 FieldSchema 도 OpenAPI 스키마도 아님 → 변환 시 throw 한다.
                    {
                        method: 'GET',
                        path: '/bad',
                        summary: 'Bad',
                        responses: { 200: { description: 'not a schema' } } as any,
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'test-api', version: '1.0.0' },
            });
            // 정상 라우트는 살아 있고, 잘못된 라우트만 빠진다(전체 스펙은 정상 생성).
            expect(doc.paths['/ok']).toBeDefined();
            expect(doc.paths['/bad']).toBeUndefined();
        });

        it("contentType 'html' 라우트(확장 페이지)는 text/html 페이지로 문서화된다(응답 스키마 불필요)", () => {
            const doc = buildOpenApiDocument({
                routes: [
                    { method: 'GET', path: '/page', summary: 'A page', contentType: 'html' } as any,
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'test-api', version: '1.0.0' },
            });
            const op = doc.paths['/page'].get!;
            expect(op.summary).toBe('A page');
            const resp200 = (op.responses as Record<string, any>)['200'];
            expect(resp200.content['text/html']).toBeDefined();
            expect(resp200.content['text/html'].schema).toEqual({ type: 'string' });
        });

        it('schemas 가 주어지면 components.schemas 로 그대로 옮겨진다', () => {
            const userSchema = {
                type: 'object' as const,
                properties: { id: { type: 'string' as const } },
            };
            const doc = buildOpenApiDocument({
                routes: [],
                schemas: { User: userSchema },
                env: process.env,
                packageJson: { name: 'test-api', version: '1.0.0' },
            });
            expect(doc.components?.schemas?.User).toEqual(userSchema);
        });

        it('routes 의 query 파라미터가 OpenAPI parameters 로 변환된다', () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/users',
                        parameters: {
                            query: {
                                page: { type: 'number', required: false, description: 'Page' },
                            },
                        },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'test-api', version: '1.0.0' },
            });
            const op = doc.paths['/users'].get!;
            expect(op.parameters!.find((p) => p.name === 'page' && p.in === 'query')).toBeDefined();
        });

        it(':id 형식의 path 가 OpenAPI 표준 {id} 로 변환된다', () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/users/:id',
                        parameters: { params: { id: { type: 'string', required: true } } },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            expect(doc.paths['/users/{id}']).toBeDefined();
            expect(doc.paths['/users/:id']).toBeUndefined();
            const op = doc.paths['/users/{id}'].get;
            expect(op?.parameters?.find((p) => p.name === 'id' && p.in === 'path')).toBeDefined();
        });

        it("contentType 'json' 일 때 응답 content key 가 application/json 이다", () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/x',
                        contentType: 'json',
                        responses: { 200: { data: { type: 'object', required: true } } },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            const content = doc.paths['/x'].get?.responses['200']?.content;
            expect(content).toHaveProperty('application/json');
            expect(content?.['application/vnd.api+json']).toBeUndefined();
        });

        it("contentType 'jsonapi' 일 때 응답 content key 가 application/vnd.api+json 이다", () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/x',
                        contentType: 'jsonapi',
                        responses: { 200: { data: { type: 'object', required: true } } },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            const content = doc.paths['/x'].get?.responses['200']?.content;
            expect(content?.['application/vnd.api+json']).toBeDefined();
            expect(content?.['application/json']).toBeUndefined();
        });

        it("contentType 'jsonapi' 일 때 requestBody content key 도 application/vnd.api+json 이다", () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'POST',
                        path: '/x',
                        contentType: 'jsonapi',
                        parameters: { body: { name: { type: 'string', required: true } } },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            const content = doc.paths['/x'].post?.requestBody?.content;
            expect(content?.['application/vnd.api+json']).toBeDefined();
        });

        it('contentType 미지정일 때 application/json 이 기본값이다', () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/y',
                        responses: { 200: { ok: { type: 'boolean', required: true } } },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            expect(doc.paths['/y'].get?.responses['200']?.content).toHaveProperty(
                'application/json',
            );
        });

        it('responses 가 없을 때 기본 200 응답이 채워진다', () => {
            const doc = buildOpenApiDocument({
                routes: [{ method: 'POST', path: '/x' }],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            expect(doc.paths['/x']?.post?.responses['200']).toBeDefined();
        });

        it('환경변수가 servers/info 를 override 한다', () => {
            process.env.OPENAPI_TITLE = 'Custom';
            process.env.OPENAPI_SERVERS = JSON.stringify([{ url: 'https://prod.example.com' }]);
            const doc = buildOpenApiDocument({
                routes: [],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            expect(doc.info.title).toBe('Custom');
            expect(doc.servers?.[0].url).toBe('https://prod.example.com');
        });

        it('parameters.body 가 이미 OpenAPI 객체 schema 일 때 그대로 사용된다 ($ref 보존)', () => {
            const body = {
                type: 'object',
                required: ['data'],
                properties: {
                    data: { $ref: '#/components/schemas/UserAttributes' },
                },
            };
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'POST',
                        path: '/x',
                        contentType: 'jsonapi',
                        parameters: { body: body as any },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            const reqSchema = doc.paths['/x']?.post?.requestBody?.content?.[
                'application/vnd.api+json'
            ]?.schema as any;
            expect(reqSchema.required).toEqual(['data']);
            expect(reqSchema.properties.data).toEqual({
                $ref: '#/components/schemas/UserAttributes',
            });
        });

        it('responses[code] 가 이미 OpenAPI 객체 schema 일 때 그대로 사용된다 ($ref 보존)', () => {
            const responseSchema = {
                type: 'object',
                required: ['data'],
                properties: {
                    data: { $ref: '#/components/schemas/User' },
                },
            };
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/x',
                        contentType: 'jsonapi',
                        responses: { 200: responseSchema as any },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            const resSchema = doc.paths['/x']?.get?.responses['200']?.content?.[
                'application/vnd.api+json'
            ]?.schema as any;
            expect(resSchema.required).toEqual(['data']);
            expect(resSchema.properties.data).toEqual({ $ref: '#/components/schemas/User' });
        });

        it('직접 $ref 만 있는 schema 도 그대로 통과한다', () => {
            const doc = buildOpenApiDocument({
                routes: [
                    {
                        method: 'GET',
                        path: '/x',
                        contentType: 'jsonapi',
                        responses: { 200: { $ref: '#/components/schemas/User' } as any },
                    },
                ],
                schemas: {},
                env: process.env,
                packageJson: { name: 'a', version: '1' },
            });
            const resSchema =
                doc.paths['/x']?.get?.responses['200']?.content?.['application/vnd.api+json']
                    ?.schema;
            expect(resSchema).toEqual({ $ref: '#/components/schemas/User' });
        });
    });

    describe('경로 파라미터', () => {
        const build = (route: any) =>
            buildOpenApiDocument({ routes: [route], schemas: {}, env: {}, packageJson: {} });

        it('선언하지 않은 폴더 파라미터도 문서에 나온다', () => {
            const spec = build({
                method: 'GET',
                path: '/users/:userId/posts/:postId',
                parameters: {
                    params: { postId: { type: 'uuid' }, stray: { type: 'string' } },
                },
            });
            expect(spec.paths['/users/{userId}/posts/{postId}']?.get?.parameters).toEqual([
                { name: 'userId', in: 'path', required: true, schema: { type: 'string' } },
                {
                    name: 'postId',
                    in: 'path',
                    required: true,
                    schema: { type: 'string', format: 'uuid' },
                },
            ]);
        });

        it('multipart 라우트는 요청만 multipart/form-data 이고 응답은 JSON 이다', () => {
            const spec = build({
                method: 'POST',
                path: '/upload',
                contentType: 'multipart',
                parameters: {
                    body: multipartBody([
                        { name: 'avatar', maxCount: 1 },
                        { name: 'photos', maxCount: 3 },
                    ]),
                },
            });
            const operation = spec.paths['/upload']?.post;
            expect(operation?.requestBody?.content).toEqual({
                'multipart/form-data': {
                    schema: {
                        type: 'object',
                        properties: {
                            avatar: { type: 'string', format: 'binary' },
                            photos: {
                                type: 'array',
                                items: { type: 'string', format: 'binary' },
                                maxItems: 3,
                            },
                        },
                    },
                },
            });
            expect(Object.keys(operation?.responses['200']?.content ?? {})).toEqual([
                'application/json',
            ]);
        });

        it('필드 이름을 정하지 않은 업로드(ANY)는 모든 필드에 파일을 받는다', () => {
            expect(multipartBody()).toEqual({
                type: 'object',
                properties: {},
                additionalProperties: { type: 'string', format: 'binary' },
            });
        });
    });
});
