import { log } from '@ext/winston';
import { RequestHandler } from '@lib/http/validation/requestHandler';
import { Schema, Validator } from '@lib/http/validation/validator';

const DECIMAL = '0.000000157500000000';

/** 응답 검증은 핸들러가 낸 값을 바꾸지 않는다. 계약과 타입이 다르면 알리기만 한다. */
describe('Validator — 응답 값 보존', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
        warn = jest.spyOn(log, 'Warn').mockImplementation(() => log);
    });
    afterEach(() => warn.mockRestore());

    const send = (data: unknown, schema: Schema) => Validator.validate(data, schema, 'response');

    it('number 로 적은 칸의 십진 문자열을 그대로 보내고 값 없이 경고한다', () => {
        const result = send({ price: DECIMAL }, { price: { type: 'number' } });

        expect(result).toEqual({ isValid: true, errors: [], data: { price: DECIMAL } });
        expect(warn).toHaveBeenCalledTimes(1);
        const message = JSON.stringify(warn.mock.calls[0]);
        expect(message).toContain('price');
        expect(message).toContain('number');
        expect(message).toContain('string');
        expect(message).not.toContain(DECIMAL);
    });

    it('boolean 으로 적은 칸의 문자열을 그대로 보내고 경고한다', () => {
        const result = send({ on: 'true' }, { on: { type: 'boolean' } });

        expect(result.data).toEqual({ on: 'true' });
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it('중첩 객체 안에서도 그대로 보내고 전체 경로로 경고한다', () => {
        const result = send(
            { cost: { unit: DECIMAL, free: 'false' } },
            {
                cost: {
                    type: 'object',
                    properties: { unit: { type: 'number' }, free: { type: 'boolean' } },
                },
            },
        );

        expect(result.data).toEqual({ cost: { unit: DECIMAL, free: 'false' } });
        expect(warn.mock.calls.map(([message]) => message)).toEqual([
            expect.stringContaining('cost.unit'),
            expect.stringContaining('cost.free'),
        ]);
    });

    it('목록 응답은 같은 필드를 원소마다 경고하지 않는다', () => {
        const rows = [{ price: '1.10' }, { price: '2.20' }, { price: '3.30' }];
        const schema: Schema = { price: { type: 'number' } };

        expect(RequestHandler.validateAndFilterResponse(rows, schema)).toEqual(rows);
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it('타입이 맞으면 경고하지 않는다', () => {
        const data = { price: 1.5, on: false };
        expect(send(data, { price: { type: 'number' }, on: { type: 'boolean' } }).data).toEqual(
            data,
        );
        expect(warn).not.toHaveBeenCalled();
    });

    it('숫자가 아닌 문자열과 범위를 벗어난 값은 여전히 거절한다', () => {
        expect(send({ price: 'abc' }, { price: { type: 'number' } }).isValid).toBe(false);
        expect(send({ price: '5' }, { price: { type: 'number', max: 3 } }).isValid).toBe(false);
    });

    it('요청은 지금처럼 변환한 값을 준다', () => {
        const result = Validator.validate(
            { price: '1.5', on: 'true' },
            { price: { type: 'number' }, on: { type: 'boolean' } },
        );
        expect(result.data).toEqual({ price: 1.5, on: true });
        expect(warn).not.toHaveBeenCalled();
    });
});
