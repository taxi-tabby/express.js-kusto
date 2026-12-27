import { log } from '@ext/winston';
import { Validator, type FieldSchema, type Schema } from '@lib/http/validation/validator';

const errorsOf = (data: unknown, schema: Schema) =>
    Validator.validate(data, schema).errors.map(({ field, message }) => [field, message]);

describe('배열 원소 검증 (items)', () => {
    const tags: Schema = { tags: { type: 'array', items: { type: 'string' } } };

    it('원소마다 검사하고 오류에 위치를 적는다', () => {
        expect(errorsOf({ tags: ['a', 1, { x: 1 }] }, tags)).toEqual([
            ['tags[1]', 'tags[1] must be a string'],
            ['tags[2]', 'tags[2] must be a string'],
        ]);
        expect(Validator.validate({ tags: ['a', ''] }, tags).data).toEqual({ tags: ['a', ''] });
        expect(Validator.validate({}, tags).isValid).toBe(true);
    });

    it('items 가 없으면 전처럼 원소를 보지 않는다', () => {
        const value = { a: [1, { x: 1 }, null] };
        expect(Validator.validate(value, { a: { type: 'array' } }).data).toEqual(value);
    });

    it('null 원소는 required: false 일 때만 받는다', () => {
        expect(errorsOf({ tags: [null] }, tags)).toEqual([['tags[0]', 'tags[0] is required']]);
        const nullable: Schema = {
            tags: { type: 'array', items: { type: 'string', required: false } },
        };
        expect(Validator.validate({ tags: [null] }, nullable).data).toEqual({ tags: [null] });
    });

    it.each<FieldSchema>([
        { type: 'object', properties: { id: { type: 'number', required: true } } },
        { type: 'object', required: false },
        { type: 'array' },
        { type: 'number' },
        { type: 'file' },
        { type: 'string', minLength: 1 },
        { type: 'string', custom: (value) => value !== '' },
        { type: 'string', required: true },
    ])('빈 문자열 원소는 "비우기" 가 아니라 값으로 검사한다: %j', (items) => {
        const result = Validator.validate({ a: [''] }, { a: { type: 'array', items } });
        expect(result.errors.map((error) => error.field)).toEqual(['a[0]']);
    });

    it('요청에서는 원소도 변환하고, 배열의 enum 과 custom 은 변환한 값을 본다', () => {
        const custom = jest.fn(() => true);
        const schema: Schema = {
            ids: { type: 'array', items: { type: 'number', min: 1 }, enum: [1, 2], custom },
        };
        const body = { ids: ['1', 2] };
        expect(Validator.validate(body, schema).data).toEqual({ ids: [1, 2] });
        expect(custom).toHaveBeenCalledWith([1, 2]);
        expect(body).toEqual({ ids: ['1', 2] });
        expect(errorsOf({ ids: ['0'] }, schema)).toEqual([['ids[0]', 'ids[0] must be at least 1']]);
    });

    it('객체 원소와 배열의 배열도 검사한다', () => {
        const schema: Schema = {
            rows: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        id: { type: 'number', required: true },
                        grid: {
                            type: 'array',
                            items: { type: 'array', items: { type: 'boolean' } },
                        },
                    },
                },
            },
        };
        expect(
            Validator.validate({ rows: [{ id: '7', grid: [['true']], extra: 1 }] }, schema).data,
        ).toEqual({ rows: [{ id: 7, grid: [[true]] }] });
        expect(errorsOf({ rows: [{ id: 1, grid: [[true, 'x']] }, {}] }, schema)).toEqual([
            ['rows[0].grid[0][1]', 'rows[0].grid[0][1] must be a boolean'],
            ['rows[1].id', 'rows[1].id is required'],
        ]);
    });

    it('길이를 먼저 보고, 원소 오류는 20개에서 멈춘다', () => {
        const bad = Array.from({ length: 1000 }, () => 1);
        expect(errorsOf({ tags: bad }, tags)).toHaveLength(20);
        expect(errorsOf({ tags: bad }, { tags: { ...tags.tags!, maxLength: 3 } })).toEqual([
            ['tags', 'tags must be at most 3 characters/items'],
        ]);
    });

    it.each<[string, Schema]>([
        ['배열', { t: { type: 'array', sensitive: true, items: { type: 'number' } } }],
        ['원소', { t: { type: 'array', items: { type: 'number', sensitive: true } } }],
    ])('%s 를 비공개로 표시하면 값을 싣지 않는다', (_label, schema) => {
        expect(JSON.stringify(Validator.validate({ t: ['secret'] }, schema).errors)).not.toContain(
            'secret',
        );
    });

    it('원소가 비공개면 배열 전체의 오류에도 값을 싣지 않는다', () => {
        const schema: Schema = {
            t: { type: 'array', maxLength: 1, items: { type: 'string', sensitive: true } },
        };
        const { errors } = Validator.validate({ t: ['secret', 'x'] }, schema);
        expect(errors[0]!.value).toBe('[REDACTED]');
    });

    it('자기 자신을 품은 스키마(트리)도 오류를 돌려준다', () => {
        const node: FieldSchema = { type: 'object', properties: { name: { type: 'string' } } };
        node.properties!.children = { type: 'array', items: node };
        expect(errorsOf({ root: { children: [{ children: [3] }] } }, { root: node })).toEqual([
            ['root.children[0].children[0]', 'root.children[0].children[0] must be an object'],
        ]);
    });

    describe('응답', () => {
        it('원소 값을 바꾸지 않고, 선언하지 않은 필드는 뺀다', () => {
            const schema: Schema = {
                prices: { type: 'array', items: { type: 'number' } },
                rows: {
                    type: 'array',
                    items: { type: 'object', properties: { id: { type: 'string' } } },
                },
            };
            const { data } = Validator.validate(
                { prices: ['0.10'], rows: [{ id: 'a', password: 'p' }] },
                schema,
                'response',
            );
            expect(data).toEqual({ prices: ['0.10'], rows: [{ id: 'a' }] });
        });

        it('선언하지 않은 필드의 경고를 원소마다 되풀이하지 않는다', () => {
            const warn = jest.spyOn(log, 'Warn').mockImplementation(() => log);
            try {
                const schema: Schema = {
                    rows: {
                        type: 'array',
                        items: { type: 'object', properties: { id: { type: 'number' } } },
                    },
                };
                const rows = Array.from({ length: 50 }, (_, id) => ({ id, extra: 1 }));
                Validator.validate({ rows }, schema, 'response');
                expect(warn).toHaveBeenCalledTimes(1);
                expect(warn.mock.calls[0]![0]).toContain('rows[0].extra');
            } finally {
                warn.mockRestore();
            }
        });
    });
});
