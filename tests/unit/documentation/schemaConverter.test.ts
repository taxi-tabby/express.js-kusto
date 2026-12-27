import { fieldToOpenApi, schemaToOpenApi } from '@lib/devtools/documentation/schemaConverter';
import { FieldSchema } from '@lib/http/validation/validator';

describe('schemaConverter', () => {
    describe('fieldToOpenApi', () => {
        it('type=string + min/max 일 때 type/minLength/maxLength 로 변환된다', () => {
            const field: FieldSchema = { type: 'string', min: 3, max: 50 };
            const result = fieldToOpenApi(field);
            expect(result).toEqual({ type: 'string', minLength: 3, maxLength: 50 });
        });

        it('type=number + min/max 일 때 minimum/maximum 으로 변환된다', () => {
            const field: FieldSchema = { type: 'number', min: 0, max: 100 };
            const result = fieldToOpenApi(field);
            expect(result).toEqual({ type: 'number', minimum: 0, maximum: 100 });
        });

        it('type=email 일 때 type=string + format=email 로 변환된다', () => {
            const field: FieldSchema = { type: 'email' };
            const result = fieldToOpenApi(field);
            expect(result).toEqual({ type: 'string', format: 'email' });
        });

        it('type=url 일 때 type=string + format=uri 로 변환된다', () => {
            const field: FieldSchema = { type: 'url' };
            const result = fieldToOpenApi(field);
            expect(result).toEqual({ type: 'string', format: 'uri' });
        });

        it('type=file 일 때 type=string + format=binary 로 변환된다', () => {
            const field: FieldSchema = { type: 'file' };
            const result = fieldToOpenApi(field);
            expect(result).toEqual({ type: 'string', format: 'binary' });
        });

        it('type=array 일 때 type=array 로 변환된다', () => {
            const field: FieldSchema = { type: 'array', min: 1, max: 10 };
            const result = fieldToOpenApi(field);
            expect(result.type).toBe('array');
            expect(result.minItems).toBe(1);
            expect(result.maxItems).toBe(10);
        });

        it('enum 이 있을 때 그대로 OpenAPI enum 으로 옮겨진다', () => {
            const field: FieldSchema = { type: 'string', enum: ['a', 'b', 'c'] };
            const result = fieldToOpenApi(field);
            expect(result.enum).toEqual(['a', 'b', 'c']);
        });

        it('pattern (RegExp) 이 있을 때 source 가 OpenAPI pattern 으로 옮겨진다', () => {
            const field: FieldSchema = { type: 'string', pattern: /^[A-Z]+$/ };
            const result = fieldToOpenApi(field);
            expect(result.pattern).toBe('^[A-Z]+$');
        });

        it('알 수 없는 type 일 때 throw 한다', () => {
            const field = { type: 'unknown' as any };
            expect(() => fieldToOpenApi(field)).toThrow(/Unknown FieldSchema type/);
        });
    });

    describe('schemaToOpenApi', () => {
        it('빈 schema 일 때 properties 가 빈 객체인 object schema 를 반환한다', () => {
            const result = schemaToOpenApi({});
            expect(result).toEqual({ type: 'object', properties: {} });
        });

        it('required: true 인 필드만 required 배열에 포함된다', () => {
            const result = schemaToOpenApi({
                name: { type: 'string', required: true },
                age: { type: 'number' },
            });
            expect(result.required).toEqual(['name']);
            expect(result.properties.name).toEqual({ type: 'string' });
            expect(result.properties.age).toEqual({ type: 'number' });
        });

        it('required 필드가 없을 때 required 키 자체를 생략한다', () => {
            const result = schemaToOpenApi({ x: { type: 'string' } });
            expect((result as any).required).toBeUndefined();
        });
    });

    describe('중첩과 설명', () => {
        it('properties 를 재귀로 옮기고 하위 required 와 description 을 지킨다', () => {
            expect(
                fieldToOpenApi({
                    type: 'object',
                    description: '배송지',
                    properties: {
                        city: { type: 'string', required: true },
                        geo: { type: 'object', properties: { lat: { type: 'number' } } },
                    },
                }),
            ).toEqual({
                type: 'object',
                description: '배송지',
                properties: {
                    city: { type: 'string' },
                    geo: { type: 'object', properties: { lat: { type: 'number' } } },
                },
                required: ['city'],
            });
        });

        it('uuid 와 minLength/maxLength 를 옮긴다', () => {
            expect(fieldToOpenApi({ type: 'uuid' })).toEqual({ type: 'string', format: 'uuid' });
            expect(fieldToOpenApi({ type: 'string', minLength: 2, maxLength: 5 })).toEqual({
                type: 'string',
                minLength: 2,
                maxLength: 5,
            });
        });

        it('배열의 items 는 원소 스키마가 되고 enum 과 합쳐진다', () => {
            expect(
                fieldToOpenApi({
                    type: 'array',
                    items: { type: 'object', properties: { id: { type: 'uuid', required: true } } },
                }),
            ).toEqual({
                type: 'array',
                items: {
                    type: 'object',
                    properties: { id: { type: 'string', format: 'uuid' } },
                    required: ['id'],
                },
            });
            expect(
                fieldToOpenApi({ type: 'array', items: { type: 'string' }, enum: ['a'] }),
            ).toEqual({ type: 'array', items: { type: 'string', enum: ['a'] } });
        });

        it('자기 자신을 품은 스키마는 한 번만 펼친다', () => {
            const node: FieldSchema = { type: 'object', properties: {} };
            node.properties!.children = { type: 'array', items: node };
            expect(fieldToOpenApi(node)).toEqual({
                type: 'object',
                properties: { children: { type: 'array', items: { type: 'object' } } },
            });
        });

        it('배열의 enum 은 원소에 적용된다', () => {
            expect(fieldToOpenApi({ type: 'array', enum: ['a', 'b'] })).toEqual({
                type: 'array',
                items: { enum: ['a', 'b'] },
            });
        });
    });
});
