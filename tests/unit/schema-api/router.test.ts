import express from 'express';
import request from 'supertest';
import { CrudSchemaRegistry } from '@lib/devtools/schema-api/crudSchemaRegistry';
import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { SchemaApiRouter } from '@lib/devtools/schema-api/schemaApiRouter';
import { snapshotEnv } from '@tests/_setup/env-fixture';
import { BLOG_SCHEMA, clientWithSchema } from './_schema';

describe('/api/schema', () => {
    let restoreEnv: () => void;
    const app = express().use('/api/schema', new SchemaApiRouter().getRouter());
    const registry = CrudSchemaRegistry.getInstance();

    beforeEach(() => {
        restoreEnv = snapshotEnv();
        process.env.NODE_ENV = 'development';
        process.env.ENABLE_SCHEMA_API = 'true';
        delete process.env.SCHEMA_API_ALLOW_REMOTE;
        registry.clearAllSchemas();
        registry.autoRegisterAllModels(
            new PrismaSchemaAnalyzer(clientWithSchema(BLOG_SCHEMA), 'blog'),
            'blog',
        );
    });
    afterEach(() => {
        registry.clearAllSchemas();
        restoreEnv();
    });

    it('운영에서는 플래그가 켜져 있어도 403', async () => {
        process.env.NODE_ENV = 'production';
        const res = await request(app).get('/api/schema/');
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FEATURE_DISABLED');
    });

    it('프록시를 거친 요청은 SCHEMA_API_ALLOW_REMOTE=true 일 때만 받는다', async () => {
        const viaProxy = () =>
            request(app).get('/api/schema/').set('X-Forwarded-For', '203.0.113.9');
        expect((await viaProxy()).body.error.code).toBe('FORBIDDEN');
        process.env.SCHEMA_API_ALLOW_REMOTE = 'true';
        expect((await viaProxy()).status).toBe(200);
    });

    it.each(['/api/schema/', '/api/schema/database/blog'])(
        '%s 는 기본이 TypeORM 형식이고 ?format=raw 는 내부 표현이다',
        async (path) => {
            const standard = await request(app).get(path);
            expect(standard.body.data[0].entityName).toBe('User');
            const raw = await request(app).get(`${path}?format=raw`);
            const schemas = raw.body.data.schemas ?? raw.body.data;
            expect(schemas[0]).toMatchObject({ modelName: 'User', isAutoRegistered: true });
        },
    );

    it('없는 모델은 404', async () => {
        expect((await request(app).get('/api/schema/database/blog/Nope')).status).toBe(404);
    });
});
