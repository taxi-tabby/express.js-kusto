/** 스키마 텍스트를 지닌 가짜 Prisma 클라이언트 — 분석기는 클라이언트에 내장된 스키마만 읽는다. */
export const clientWithSchema = (schema: string) => ({ _engineConfig: { inlineSchema: schema } });

export const BLOG_SCHEMA = `
generator client {
  provider = "prisma-client-js"
}
datasource db {
  provider = "postgresql"
}

enum Role {
  ADMIN
  USER
}

model User {
  id        Int       @id @default(autoincrement())
  email     String    @unique @map("email_address")
  role      Role      @default(USER)
  tags      String[]
  bio       String?
  updatedAt DateTime  @updatedAt
  posts     Post[]
  profile   Profile?

  @@map("app_users")
}

model Profile {
  id     String @id @default(uuid())
  userId Int    @unique
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
}

model Post {
  id         String     @id @default(uuid())
  title      String
  deletedAt  DateTime?
  authorId   Int
  author     User       @relation(fields: [authorId], references: [id])
  reviewerId Int?
  categories Category[]
}

model Category {
  id    String @id
  posts Post[]
}

model OrderItem {
  orderId String
  sku     String
  @@id([orderId, sku])
}
`;
