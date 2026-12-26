import { CrudSchemaRegistry } from '@lib/devtools/schema-api/crudSchemaRegistry';
import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { snapshotEnv } from '@tests/_setup/env-fixture';
import { BLOG_SCHEMA, clientWithSchema } from './_schema';

describe('CrudSchemaRegistry', () => {
    const registry = CrudSchemaRegistry.getInstance();
    const analyzer = new PrismaSchemaAnalyzer(clientWithSchema(BLOG_SCHEMA), 'blog');
    const crudInfo = (model: string) =>
        registry.getTypeOrmCompatibleSchema('blog', model).data.crudInfo;
    let restoreEnv: () => void;

    beforeEach(() => {
        restoreEnv = snapshotEnv();
        process.env.NODE_ENV = 'development';
        process.env.ENABLE_SCHEMA_API = 'true';
        registry.clearAllSchemas();
    });
    afterEach(() => {
        registry.clearAllSchemas();
        restoreEnv();
    });

    it.each([
        ['development', 'true', true],
        ['development', undefined, false],
        ['development', 'false', false],
        ['development', '1', false],
        ['production', 'true', false],
        ['staging', 'true', false],
        [undefined, 'true', false],
    ])('NODE_ENV=%s, ENABLE_SCHEMA_API=%s → %s', (nodeEnv, flag, expected) => {
        if (nodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = nodeEnv;
        if (flag === undefined) delete process.env.ENABLE_SCHEMA_API;
        else process.env.ENABLE_SCHEMA_API = flag;
        expect(registry.isSchemaApiEnabled()).toBe(expected);
    });

    it('분석기가 준비되기 전에 등록한 CRUD 도 나타난다', () => {
        registry.registerSchema('blog', 'post', '/posts', {});
        expect(registry.getSchemaCount()).toBe(0);
        registry.autoRegisterAllModels(analyzer, 'blog');
        expect(registry.getManualRegisteredSchemas().data.map((s) => s.modelName)).toEqual([
            'Post',
        ]);
        expect(registry.getAutoRegisteredSchemas().data.map((s) => s.modelName)).toEqual([
            'User',
            'Profile',
            'Category',
            'OrderItem',
        ]);
    });

    it("호출자의 only 배열을 바꾸지 않고, 적지 않은 'recover' 를 켜지 않는다", () => {
        const only: 'index'[] = ['index'];
        registry.autoRegisterAllModels(analyzer, 'blog');
        registry.registerSchema('blog', 'post', '/posts', {
            only,
            softDelete: { enabled: true, field: 'deletedAt' },
        });
        expect(only).toEqual(['index']);
        expect(registry.getSchema('blog', 'Post').data.enabledActions).toEqual(['index']);
        only.push('index');
        expect(registry.getSchema('blog', 'Post').data.enabledActions).toEqual(['index']);
    });

    it('실제 마운트 경로를 조회할 때 읽어 엔드포인트를 만든다', () => {
        let mounted = '';
        registry.autoRegisterAllModels(analyzer, 'blog');
        registry.registerSchema('blog', 'post', () => mounted, {
            except: ['update'],
            softDelete: { enabled: true, field: 'deletedAt' },
        });
        mounted = '/api/posts';
        expect(crudInfo('Post').availableEndpoints).toEqual([
            'GET /api/posts',
            'GET /api/posts/:id',
            'POST /api/posts',
            'DELETE /api/posts/:id',
            'POST /api/posts/:id/recover',
        ]);
    });

    it('필터 · include 는 옵션과 스키마가 허용하는 전부를 알린다', () => {
        registry.autoRegisterAllModels(analyzer, 'blog');
        registry.registerSchema('blog', 'user', '/users', {
            allowedIncludes: ['posts'],
            serialize: { omit: ['email'] },
        });
        expect(crudInfo('User').allowedIncludes).toEqual(['posts']);
        expect(crudInfo('User').allowedFilters).toEqual(['id', 'role', 'tags', 'bio', 'updatedAt']);
        registry.registerSchema('blog', 'user', '/users', { serialize: (row: unknown) => row });
        expect(crudInfo('User').allowedFilters).toEqual(['id']);
        registry.registerSchema('blog', 'user', '/users', { allowedFilters: [] });
        expect(crudInfo('User').allowedFilters).toEqual([]);
        expect(crudInfo('User')).toMatchObject({ allowedIncludes: [], allowedParams: [] });
        registry.registerSchema('blog', 'user', '/users', {
            allowedIncludes: 'all',
            allowedAttributes: 'all',
        });
        expect(crudInfo('User').allowedIncludes).toEqual(['posts', 'profile']);
        expect(crudInfo('User').allowedParams).toContain('email');
    });

    it('CRUD 가 없는 모델에는 액션도 경로도 지어내지 않는다', () => {
        registry.autoRegisterAllModels(analyzer, 'blog');
        expect(registry.getSchema('blog', 'User').data).toMatchObject({
            enabledActions: [],
            basePath: '',
            isAutoRegistered: true,
        });
        expect(crudInfo('User')).toMatchObject({ isConfigured: false, availableEndpoints: [] });
    });

    it('테이블 · 컬럼 · enum · 관계를 스키마 그대로 내보낸다', () => {
        registry.autoRegisterAllModels(analyzer, 'blog');
        const user = registry.getTypeOrmCompatibleSchema('blog', 'User').data;
        const column = (name: string) => user.columns.find((c: any) => c.name === name);
        expect(user.tableName).toBe('app_users');
        expect(user.columns.map((c: any) => c.name)).toEqual([
            'id',
            'email',
            'role',
            'tags',
            'bio',
            'updatedAt',
        ]);
        expect(column('email').databaseName).toBe('email_address');
        expect(column('role')).toMatchObject({ type: 'enum', enum: ['ADMIN', 'USER'] });
        expect(column('id').generationStrategy).toBe('increment');
        expect(user.relations.map((r: any) => [r.name, r.type, r.target, r.inverseSide])).toEqual([
            ['posts', 'one-to-many', 'Post', 'author'],
            ['profile', 'one-to-one', 'Profile', 'user'],
        ]);
        const post = registry.getTypeOrmCompatibleSchema('blog', 'Post').data;
        expect(post.tableName).toBe('Post');
        expect(post.relations.map((r: any) => [r.name, r.type, r.joinTable])).toEqual([
            ['author', 'many-to-one', null],
            ['categories', 'many-to-many', '_CategoryToPost'],
        ]);
    });
});
