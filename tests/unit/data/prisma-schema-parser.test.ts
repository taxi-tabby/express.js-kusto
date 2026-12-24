import { parsePrismaSchema, findPrismaModel } from '@lib/data/database/prismaSchemaParser';

/**
 * schema.prisma 파서 — CRUD 필드 정책, DB 주소 해석, Schema API 가 함께 쓰는 단일 출처.
 * 필드 하나를 빠뜨리면 CRUD 허용 목록이 틀어지므로 문자열 · 주석 · 여러 줄 속성을 모두 다룬다.
 */
const SCHEMA = `
// provider = "mysql" 이라고 적힌 주석은 무시된다
generator client {
  provider = "prisma-client-js"
  output   = "client"
}

datasource db {
  provider = "postgresql" // 실제 provider
  // url = env("LEGACY_DB_URL")
}

/// 사용자
model User {
  id        String    @id @default(uuid()) @db.Uuid
  email     String    @unique
  role      Role      @default(MEMBER)
  roles     Role[]
  settings  Json      @default("{ \\"theme\\": \\"dark\\" }")
  note      String?   @default("a // not a comment }")
  createdAt DateTime  @default(now()) @map("created_at")
  updatedAt DateTime  @updatedAt
  balance   Decimal   @default(0) @db.Decimal(12, 2)
  posts     Post[]    @relation("author")
  spot      Unsupported("point")?

  @@map("users")
  @@index([email])
}

model Post {
  id       Int    @id @default(autoincrement())
  slug     String
  authorId String @db.Uuid
  author   User   @relation("author", fields: [authorId], references: [id], onDelete: Cascade)
  labels   String[]

  @@unique([
    authorId,
    slug,
  ])
}

model PostTag {
  postId Int
  tagId  Int
  @@id([postId, tagId], name: "pk")
}

view ActiveUser {
  id String @unique
}

enum Role {
  MEMBER
  ADMIN @map("admin")
  // GHOST
}
`;

describe('parsePrismaSchema', () => {
    const schema = parsePrismaSchema(SCHEMA);
    const user = schema.models.get('User')!;
    const field = (name: string) => user.fields.find((f) => f.name === name);

    it('문자열 안의 중괄호와 // 에서 모델 블록이 끊기지 않는다', () => {
        expect(user.fields.map((f) => f.name)).toEqual([
            'id',
            'email',
            'role',
            'roles',
            'settings',
            'note',
            'createdAt',
            'updatedAt',
            'balance',
            'posts',
            'spot',
        ]);
    });

    it('스칼라 · enum · 관계 · Unsupported 를 구분한다', () => {
        expect(field('email')).toMatchObject({ kind: 'scalar', type: 'String', isList: false });
        expect(field('role')).toMatchObject({ kind: 'enum', type: 'Role', isList: false });
        expect(field('roles')).toMatchObject({ kind: 'enum', type: 'Role', isList: true });
        expect(field('posts')).toMatchObject({ kind: 'object', type: 'Post', isList: true });
        expect(field('spot')).toMatchObject({ kind: 'unsupported', isRequired: false });
    });

    it('필수 · id · unique · 기본값 · @updatedAt · @map · @db 를 읽는다', () => {
        expect(field('id')).toMatchObject({
            isId: true,
            isRequired: true,
            hasDefaultValue: true,
            nativeType: 'Uuid',
        });
        expect(field('email')).toMatchObject({ isUnique: true, hasDefaultValue: false });
        expect(field('note')).toMatchObject({ isRequired: false, hasDefaultValue: true });
        expect(field('createdAt')).toMatchObject({ dbName: 'created_at' });
        expect(field('updatedAt')).toMatchObject({ isUpdatedAt: true, hasDefaultValue: false });
        expect(field('balance')).toMatchObject({ nativeType: 'Decimal' });
    });

    it('관계의 이름 · 외래 키 · 참조 필드 · 삭제 규칙을 읽는다', () => {
        const author = schema.models.get('Post')!.fields.find((f) => f.name === 'author');
        expect(author?.relation).toEqual({
            name: 'author',
            fields: ['authorId'],
            references: ['id'],
            onDelete: 'Cascade',
        });
        expect(field('posts')?.relation).toEqual({ name: 'author', fields: [], references: [] });
    });

    it('기본 키와 여러 줄로 적은 복합 unique 를 읽는다', () => {
        expect(user.primaryKey).toEqual(['id']);
        expect(schema.models.get('PostTag')!.primaryKey).toEqual(['postId', 'tagId']);
        expect(schema.models.get('Post')!.uniqueFields).toEqual([['authorId', 'slug']]);
        expect(user.uniqueFields).toEqual([['email']]);
    });

    it('테이블 이름(@@map) · 문서 주석 · view · enum 값을 읽는다', () => {
        expect(user.dbName).toBe('users');
        expect(user.documentation).toBe('사용자');
        expect(schema.models.get('ActiveUser')?.isView).toBe(true);
        expect(user.isView).toBe(false);
        expect(schema.enums.get('Role')).toEqual(['MEMBER', 'ADMIN']);
    });

    it('datasource 의 provider 는 generator 의 것과 섞이지 않는다', () => {
        expect(schema.datasource?.provider).toBe('postgresql');
    });

    it('주석 처리된 url 은 실제 url 이 아니라 따로 구분해 돌려준다', () => {
        expect(schema.datasource?.urlEnvVar).toBeUndefined();
        expect(schema.datasource?.commentedUrlEnvVar).toBe('LEGACY_DB_URL');
        const live = parsePrismaSchema(
            'datasource db {\n  provider = "sqlite"\n  url = env("REAL_URL") // env("NOT_THIS")\n}',
        );
        expect(live.datasource).toEqual({ provider: 'sqlite', urlEnvVar: 'REAL_URL' });
    });

    it('CRLF 파일도 같게 읽는다', () => {
        const crlf = parsePrismaSchema(SCHEMA.replace(/\n/g, '\r\n'));
        expect(crlf.models.get('User')).toEqual(user);
        expect(crlf.enums.get('Role')).toEqual(['MEMBER', 'ADMIN']);
    });

    it('빈 입력이나 깨진 입력에서 던지지 않는다', () => {
        expect(parsePrismaSchema('').models.size).toBe(0);
        expect(parsePrismaSchema('model User {\n  id String @id').models.size).toBe(0);
    });
});

describe('findPrismaModel', () => {
    const schema = parsePrismaSchema(SCHEMA);

    it('Prisma 클라이언트 속성 이름(첫 글자 소문자)으로도 찾는다', () => {
        expect(findPrismaModel(schema, 'PostTag')?.name).toBe('PostTag');
        expect(findPrismaModel(schema, 'postTag')?.name).toBe('PostTag');
    });

    it('첫 글자가 아닌 대소문자 차이는 다른 이름으로 본다', () => {
        expect(findPrismaModel(schema, 'posttag')).toBeUndefined();
        expect(findPrismaModel(schema, 'Nope')).toBeUndefined();
        expect(findPrismaModel(schema, '')).toBeUndefined();
    });
});
