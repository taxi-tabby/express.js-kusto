import { serialize } from '@lib/http/serialization/serializer';

it('toJSON 의 결과를 쓰고, 그 안의 BigInt 도 변환한다', () => {
    class User {
        password = 'x';
        toJSON() {
            return { id: 1n };
        }
    }
    expect(serialize({ user: new User(), url: new URL('http://a.test/') })).toEqual({
        user: { id: '1' },
        url: 'http://a.test/',
    });
});

it('바이트는 base64 문자열이 된다', () => {
    expect(serialize({ a: Buffer.from('hi'), b: new Uint8Array([104, 105]) })).toEqual({
        a: 'aGk=',
        b: 'aGk=',
    });
});
