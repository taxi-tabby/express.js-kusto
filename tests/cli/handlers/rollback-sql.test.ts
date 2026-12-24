export {};
// Suppress CLI side effects before importing the module
const originalArgv = process.argv;
const originalExit = process.exit;
process.argv = ['node', 'kusto-db-cli'];
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - mock exit during import
process.exit = ((_code?: number) => undefined) as never;
const origErr = console.error;
const origLog = console.log;
console.error = () => {};
console.log = () => {};

const { generateRollbackSQL } = require('@/src/core/scripts/kusto-db-cli');

process.argv = originalArgv;
process.exit = originalExit;
console.error = origErr;
console.log = origLog;

describe('generateRollbackSQL', () => {
    it('CREATE TABLE 문이 들어올 때 DROP TABLE 문을 반환한다', () => {
        const result = generateRollbackSQL('CREATE TABLE users (id INT, name TEXT)');
        expect(result).toMatch(/DROP TABLE.*users/i);
    });

    it('ALTER TABLE ADD COLUMN 문이 들어올 때 DROP COLUMN 문을 포함한다', () => {
        const result = generateRollbackSQL('ALTER TABLE users ADD COLUMN email TEXT');
        expect(result).toMatch(/ALTER TABLE.*users.*DROP COLUMN.*email/i);
    });

    const statements = (sql: string): string[] =>
        generateRollbackSQL(sql)
            .split('\n')
            .filter((line: string) => line !== '' && !line.startsWith('-- Auto-generated'));

    it('Prisma 가 만든 마이그레이션을 이름의 따옴표를 지키며 역순으로 되돌린다', () => {
        expect(
            statements(`
-- CreateEnum
CREATE TYPE "Role" AS ENUM ('USER', 'A;B');
-- CreateTable
CREATE TABLE "public"."User" (
    "id" SERIAL NOT NULL,
    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
-- AlterTable
ALTER TABLE "Post" ADD COLUMN     "age" INTEGER DEFAULT 1,
ADD COLUMN     "price" DECIMAL(10,2);
CREATE UNIQUE INDEX "User_email_key" ON "public"."User"("email");
ALTER TABLE "Post" ADD CONSTRAINT "Post_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE;
`),
        ).toEqual([
            'ALTER TABLE "Post" DROP CONSTRAINT "Post_authorId_fkey";',
            'DROP INDEX "public"."User_email_key";',
            'ALTER TABLE "Post" DROP COLUMN "price";',
            'ALTER TABLE "Post" DROP COLUMN "age";',
            'DROP TABLE "public"."User";',
            'DROP TYPE "Role";',
        ]);
    });

    it('되돌리지 못하는 문장은 빠뜨리지 않고 주석으로 남긴다', () => {
        expect(
            statements(
                'DROP TABLE "Old"; ALTER TABLE "A" ADD COLUMN "x" INT, DROP COLUMN "y"; CREATE TABLE "B" ("id" INT);',
            ),
        ).toEqual([
            '-- NOT REVERSED: ALTER TABLE "A" ADD COLUMN "x" INT, DROP COLUMN "y"',
            '-- NOT REVERSED: DROP TABLE "Old"',
            'DROP TABLE "B";',
        ]);
    });

    it('MySQL 인덱스는 테이블과 함께 지운다', () => {
        expect(statements('CREATE INDEX `Post_a_idx` ON `Post`(`a`);')).toEqual([
            'DROP INDEX `Post_a_idx` ON `Post`;',
        ]);
    });
});
