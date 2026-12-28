import { ExpressRouter } from '@lib/http/routing/expressRouter';
import { DocumentationGenerator } from '@lib/devtools/documentation/documentationGenerator';
import { PrismaSchemaAnalyzer } from '@lib/devtools/schema-api/prismaSchemaAnalyzer';
import { prismaManager } from '@lib/data/database/prismaManager';
import { snapshotEnv } from '@tests/_setup/env-fixture';

/** 헬퍼가 아니라 실제 `router.CRUD()` 가 등록한 문서를 검사한다. */
describe('두 데이터베이스에 같은 이름의 모델이 있을 때 CRUD() 의 문서', () => {
    const user = (field: string) =>
        `model User {\n  id String @id @default(uuid())\n  ${field} String\n  deletedAt DateTime?\n}\n`;
    const databases: Record<string, string> = {
        docsMain: user('email'),
        docsOrders: user('vendorCode'),
    };
    let restoreEnv: () => void;

    beforeEach(() => {
        restoreEnv = snapshotEnv();
        process.env.AUTO_DOCS = 'true';
        process.env.NODE_ENV = 'development';
        DocumentationGenerator.reset();
        const client = (name: string) =>
            ({ _engineConfig: { inlineSchema: databases[name] } }) as any;
        jest.spyOn(PrismaSchemaAnalyzer, 'getInstance').mockImplementation(
            (prisma, name) => new PrismaSchemaAnalyzer(prisma, name),
        );
        jest.spyOn(prismaManager, 'getAvailableDatabases').mockReturnValue(Object.keys(databases));
        jest.spyOn(prismaManager, 'getClientSync').mockImplementation(client);
        jest.spyOn(prismaManager, 'getWrap').mockImplementation(client);
    });
    afterEach(() => {
        jest.restoreAllMocks();
        DocumentationGenerator.reset();
        restoreEnv();
    });

    it('모든 $ref 가 풀리고 각 라우트는 자기 데이터베이스의 필드를 보여 준다', () => {
        for (const [path, database] of [
            ['/users', 'docsMain'],
            ['/vendors', 'docsOrders'],
        ] as const) {
            const router = new ExpressRouter();
            router.setBasePath(path);
            router.CRUD(database as any, 'user' as any, {
                except: [],
                allowedAttributes: 'all',
                serialize: 'all',
                softDelete: { enabled: true, field: 'deletedAt' },
            });
            router.build();
        }

        const spec = JSON.parse(JSON.stringify(DocumentationGenerator.generateOpenAPISpec()));
        const schemas = spec.components.schemas;
        const refs = [...JSON.stringify(spec).matchAll(/"#\/components\/schemas\/([^"]+)"/g)].map(
            (match) => match[1]!,
        );
        expect(refs.length).toBeGreaterThan(0);
        expect([...new Set(refs)].filter((name) => !(name in schemas))).toEqual([]);

        // 라우트마다 남의 데이터베이스를 가리키는 $ref 가 하나도 없어야 한다.
        for (const [path, database] of [
            ['/users', 'docsMain'],
            ['/vendors', 'docsOrders'],
        ] as const) {
            const own = Object.entries(spec.paths).filter(([route]) => route.startsWith(path));
            const names = [
                ...JSON.stringify(own).matchAll(/"#\/components\/schemas\/([^"]+)"/g),
            ].map((match) => match[1]!);
            expect([...new Set(names)].sort()).toEqual([
                'JsonApiError',
                `${database}.User`,
                `${database}.UserAttributes`,
                `${database}.UserAttributesUpdate`,
                `${database}.UserRelationships`,
            ]);
        }
        expect(schemas['docsMain.UserAttributes'].properties).toHaveProperty('email');
        expect(schemas['docsOrders.UserAttributes'].properties).toHaveProperty('vendorCode');
    });
});
