import { Schema, ValidationMode, Validator } from '@lib/http/validation/validator';

/** 한 필드만 검증하고 [통과 여부, 변환된 값] 을 돌려준다. */
function check(field: Schema[string], value: unknown, mode?: ValidationMode): [boolean, unknown] {
    const result = Validator.validate({ f: value }, { f: field }, mode);
    return [result.isValid, result.data?.f];
}

describe('email', () => {
    it('10만 자짜리 악성 입력도 즉시 거절한다 (제곱 시간 정규식 금지)', () => {
        const startedAt = Date.now();
        expect(check({ type: 'email' }, `a@${'.'.repeat(100_000)}@`)[0]).toBe(false);
        expect(Date.now() - startedAt).toBeLessThan(200);
    });

    it.each([
        ['a@b.co', true],
        ['first.last+tag@sub.example.com', true],
        ['한글@예시.한국', true],
        ['a@b', false],
        ['a@b..co', false],
        [`${'a'.repeat(249)}@b.co`, true],
        [`${'a'.repeat(250)}@b.co`, false],
    ])('%s -> %s', (value, ok) => {
        expect(check({ type: 'email' }, value)[0]).toBe(ok);
    });
});

describe('number', () => {
    it.each([
        ['5', 5],
        [' 7 ', 7],
        ['-1.5', -1.5],
        ['1e3', 1000],
        [5, 5],
    ])('%p 를 숫자 %p 로 변환해 돌려준다', (value, expected) => {
        expect(check({ type: 'number' }, value)).toEqual([true, expected]);
    });

    it.each(['5abc', '1 OR 1=1', '0x1F', 'Infinity', ' ', '12345678901234567890', NaN, [5], true])(
        '숫자가 아닌 %p 는 거절한다',
        (value) => {
            expect(check({ type: 'number' }, value)[0]).toBe(false);
        },
    );

    it('긴 숫자 문자열을 선형 시간에 판정한다', () => {
        const startedAt = Date.now();
        expect(check({ type: 'number' }, `${'1'.repeat(100_000)}x`)[0]).toBe(false);
        expect(Date.now() - startedAt).toBeLessThan(200);
    });

    it('pattern 은 변환 전 원래 문자열에 적용한다', () => {
        const field: Schema[string] = { type: 'number', pattern: /^\d{3}$/ };
        expect(check(field, '012')).toEqual([true, 12]);
        expect(check(field, '12')[0]).toBe(false);
    });
});

describe('boolean', () => {
    it.each([
        ['true', true],
        ['FALSE', false],
        [false, false],
    ])('%p 를 %p 로 변환해 돌려준다', (value, expected) => {
        expect(check({ type: 'boolean' }, value)).toEqual([true, expected]);
    });
});

it('g 플래그가 붙은 pattern 도 같은 값에 매번 같은 답을 낸다', () => {
    const field: Schema[string] = { type: 'string', pattern: /^[A-Z]{3}$/g };
    expect([1, 2, 3, 4].map(() => check(field, 'ABC')[0])).toEqual([true, true, true, true]);
});

describe('길이 · 기본값 · uuid', () => {
    it('minLength / maxLength 를 문자열과 배열에 적용한다', () => {
        expect(check({ type: 'string', minLength: 8 }, 'a')[0]).toBe(false);
        expect(check({ type: 'string', minLength: 8 }, 'abcdefgh')[0]).toBe(true);
        expect(check({ type: 'string', maxLength: 3 }, 'abcd')[0]).toBe(false);
        expect(check({ type: 'array', maxLength: 1 }, [1, 2])[0]).toBe(false);
    });

    it('값이 없으면 default 를 채우고, 값이 있으면 그대로 둔다', () => {
        const schema: Schema = {
            page: { type: 'number', default: 1 },
            success: { type: 'boolean', required: true, default: false },
        };
        expect(Validator.validate({}, schema).data).toEqual({ page: 1, success: false });
        expect(Validator.validate({ page: '3', success: true }, schema).data).toEqual({
            page: 3,
            success: true,
        });
    });

    it('객체 default 는 요청끼리 공유되지 않는다', () => {
        const schema: Schema = { tags: { type: 'array', default: [] } };
        Validator.validate({}, schema).data.tags.push('x');
        expect(Validator.validate({}, schema).data).toEqual({ tags: [] });
    });

    it('uuid 형식만 받는다', () => {
        expect(check({ type: 'uuid' }, '3f2504e0-4f89-11d3-9a0c-0305e82c3301')[0]).toBe(true);
        expect(check({ type: 'uuid' }, '3f2504e0')[0]).toBe(false);
    });
});

describe('선택 필드의 빈 문자열과 null ("비우기" 값)', () => {
    it('null 은 어떤 타입이든 통과하고 값으로 남는다', () => {
        for (const type of ['string', 'number', 'boolean', 'email', 'uuid', 'object'] as const) {
            expect(check({ type }, null)).toEqual([true, null]);
        }
        expect(check({ type: 'string', enum: ['user'] }, null)).toEqual([true, null]);
    });

    it('제약 없는 문자열의 빈 값은 통과하고 값으로 남는다', () => {
        expect(check({ type: 'string', min: 3 }, '')).toEqual([true, '']);
        expect(check({ type: 'object' }, '')).toEqual([true, '']);
        // 하위 필드가 정해진 객체는 빈 문자열일 수 없다.
        expect(check({ type: 'object', properties: {} }, '')[0]).toBe(false);
        expect(check({ type: 'object', properties: {} }, null)).toEqual([true, null]);
        expect(check({ type: 'array' }, '')).toEqual([true, '']);
        expect(check({ type: 'array', items: { type: 'string' } }, '')[0]).toBe(false);
    });

    it.each<[string, Schema[string]]>([
        ['enum', { type: 'string', enum: ['user'] }],
        ['pattern', { type: 'string', pattern: /^\d*$/ }],
        ['email', { type: 'email' }],
        ['uuid', { type: 'uuid' }],
        ['url', { type: 'url' }],
        ['number', { type: 'number' }],
        ['boolean', { type: 'boolean' }],
    ])('%s 필드의 빈 문자열은 거절한다', (_name, field) => {
        expect(check(field, '')[0]).toBe(false);
    });
});

describe('url', () => {
    it.each(['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x'])(
        '%s 는 기본으로 거절한다',
        (value) => {
            expect(check({ type: 'url' }, value)[0]).toBe(false);
        },
    );

    it('http/https 는 받고, protocols 로 다른 스킴을 허용한다', () => {
        expect(check({ type: 'url' }, 'https://example.com/a')[0]).toBe(true);
        expect(check({ type: 'url', protocols: ['ftp'] }, 'ftp://example.com')[0]).toBe(true);
        expect(check({ type: 'url', protocols: ['ftp'] }, 'https://example.com')[0]).toBe(false);
    });
});

describe('중첩 properties', () => {
    const schema: Schema = {
        address: {
            type: 'object',
            required: true,
            properties: {
                zip: { type: 'string', required: true, pattern: /^\d{5}$/ },
                floor: { type: 'number' },
                geo: { type: 'object', properties: { lat: { type: 'number', required: true } } },
            },
        },
    };

    it('하위 필드 위반을 점 경로로 알린다', () => {
        const result = Validator.validate({ address: { zip: "x'; DROP", geo: {} } }, schema);
        expect(result.isValid).toBe(false);
        expect(result.errors.map((e) => e.field)).toEqual(['address.zip', 'address.geo.lat']);
    });

    it('선언한 하위 필드만 변환해서 남긴다', () => {
        const result = Validator.validate(
            { address: { zip: '12345', floor: '3', role: 'root', geo: { lat: '1.5', x: 1 } } },
            schema,
        );
        expect(result.data).toEqual({
            address: { zip: '12345', floor: 3, geo: { lat: 1.5 } },
        });
    });

    it('properties 가 없는 object 는 그대로 둔다', () => {
        expect(check({ type: 'object' }, { any: { thing: 1 } })).toEqual([
            true,
            { any: { thing: 1 } },
        ]);
    });
});

it('배열의 enum 은 원소마다 검사한다', () => {
    const field: Schema[string] = { type: 'array', enum: ['a', 'b'] };
    expect(check(field, ['a', 'b'])[0]).toBe(true);
    expect(check(field, ['a', 'c'])[0]).toBe(false);
});

it('프로토타입에서 물려받은 이름은 값으로 읽지 않는다', () => {
    expect(Validator.validate({}, { constructor: { type: 'object' } } as Schema).data).toEqual({});
});

it('비공개 객체 안의 필드는 스스로 표시하지 않아도 값을 싣지 않는다', () => {
    const result = Validator.validate(
        { card: { pin: '12a4', owner: { age: 'x' } } },
        {
            card: {
                type: 'object',
                sensitive: true,
                properties: {
                    pin: { type: 'number' },
                    owner: { type: 'object', properties: { age: { type: 'number' } } },
                },
            },
        },
    );
    expect(result.errors.map((e) => [e.field, e.value])).toEqual([
        ['card.pin', '[REDACTED]'],
        ['card.owner.age', '[REDACTED]'],
    ]);
});

it('JSON 숫자도 정밀도를 잃은 정수와 Infinity 는 거절한다 (응답은 그대로)', () => {
    for (const text of ['9007199254740993', '1e400']) {
        const value = JSON.parse(text);
        expect(check({ type: 'number' }, value)[0]).toBe(false);
        expect(check({ type: 'number' }, value, 'response')[0]).toBe(true);
    }
    expect(check({ type: 'number' }, 1.5)).toEqual([true, 1.5]);
});

it('sensitive / confidential 필드와 이를 품은 객체의 값은 오류에 싣지 않는다', () => {
    const result = Validator.validate(
        { password: 'hunter2', card: { pin: '12' }, name: 5 },
        {
            password: { type: 'string', min: 20, sensitive: true },
            card: {
                type: 'object',
                custom: () => false,
                properties: { pin: { type: 'string', confidential: true } },
            },
            name: { type: 'string' },
        },
    );
    expect(result.errors.map((e) => [e.field, e.value])).toEqual([
        ['password', '[REDACTED]'],
        ['card', '[REDACTED]'],
        ['name', 5],
    ]);
});

describe('응답 모드', () => {
    it('빈 문자열은 필수 필드에서도 정상 값이다', () => {
        expect(check({ type: 'string', required: true }, '', 'response')).toEqual([true, '']);
        expect(check({ type: 'email' }, '', 'response')).toEqual([true, '']);
    });

    it('null 인 필수 필드는 여전히 위반이다', () => {
        expect(check({ type: 'string', required: true }, null, 'response')[0]).toBe(false);
    });
});
