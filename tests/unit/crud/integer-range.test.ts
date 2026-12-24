import { CrudQueryParser } from '@lib/crud/crudHelpers';
import { getSmartPrimaryKeyParser } from '@lib/crud/primaryKeyParsers';
import { ErrorFormatter } from '@lib/http/errors/errorFormatter';

/** 데이터베이스가 담을 수 없는 정수는 서버 오류(500)가 아니라 요청 오류다. */
describe('정수 범위', () => {
    const max = '9223372036854775807';
    const over = '9223372036854775808';
    const field = { type: 'BigInt', kind: 'scalar', isList: false } as const;

    it('BigInt 기본 키', () => {
        const parse = getSmartPrimaryKeyParser('id', field);
        expect(parse(max)).toBe(BigInt(max));
        expect(parse(`-${over}`)).toBe(BigInt(`-${over}`));
        expect(() => parse(over)).toThrow();
        expect(() => parse(`-${over}0`)).toThrow();
    });

    it('BigInt 필터', () => {
        const filter = (value: string) =>
            CrudQueryParser.parseQuery(
                { query: { filter: { big_gt: value } } } as any,
                'm',
                undefined,
                () => field,
            );
        expect(() => filter(max)).not.toThrow();
        expect(() => filter(over)).toThrow();
    });

    class PrismaClientKnownRequestError extends Error {
        constructor(readonly code: string) {
            super(code);
        }
    }
    it.each([
        ['P2020', 'VALUE_OUT_OF_RANGE', 422],
        ['P2033', 'VALUE_OUT_OF_RANGE', 422],
        ['P2014', 'RELATIONSHIP_VIOLATION', 422],
        ['P2017', 'RELATIONSHIP_VIOLATION', 422],
        ['P2024', 'DATABASE_ERROR', 500],
    ])('Prisma %s → %s', (prisma, code, status) => {
        const error = new PrismaClientKnownRequestError(prisma);
        expect(ErrorFormatter.mapPrismaError(error)).toEqual({ code, status });
    });
});
