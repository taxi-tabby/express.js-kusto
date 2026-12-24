import { toOpenApiPath } from '@lib/devtools/documentation/pathConverter';

describe('pathConverter', () => {
    describe('toOpenApiPath', () => {
        it('파라미터가 없는 path 일 때 그대로 반환된다', () => {
            const result = toOpenApiPath('/users');
            expect(result).toEqual({ path: '/users', parameters: [] });
        });

        it(':id 형식의 단일 파라미터일 때 {id} 로 변환된다', () => {
            const result = toOpenApiPath('/users/:id');
            expect(result.path).toBe('/users/{id}');
            expect(result.parameters).toEqual([{ name: 'id' }]);
        });

        it('중첩된 :userId/:postId 일 때 둘 다 {} 로 변환된다', () => {
            const result = toOpenApiPath('/users/:userId/posts/:postId');
            expect(result.path).toBe('/users/{userId}/posts/{postId}');
            expect(result.parameters).toEqual([{ name: 'userId' }, { name: 'postId' }]);
        });

        it('루트 / 일 때 그대로 반환된다', () => {
            const result = toOpenApiPath('/');
            expect(result).toEqual({ path: '/', parameters: [] });
        });

        it('Express 5 와일드카드 *name 은 {name} 으로, isWildcard 로 표시된다', () => {
            const result = toOpenApiPath('/files/*path');
            expect(result.path).toBe('/files/{path}');
            expect(result.parameters).toEqual([{ name: 'path', isWildcard: true }]);
        });

        it('선택 와일드카드 /{*name} 도 {name} 이다', () => {
            const result = toOpenApiPath('/nf/{*notFound}');
            expect(result.path).toBe('/nf/{notFound}');
            expect(result.parameters).toEqual([{ name: 'notFound', isWildcard: true }]);
        });

        it('슬러그 와일드카드 /:id/*wildcard 를 둘 다 변환한다', () => {
            const result = toOpenApiPath('/slug/:id/*wildcard');
            expect(result.path).toBe('/slug/{id}/{wildcard}');
            expect(result.parameters).toEqual([
                { name: 'id' },
                { name: 'wildcard', isWildcard: true },
            ]);
        });

        it('레거시 표기 :name* 와 :name(정규식) 도 {name} 으로 정리한다 (경로에 * · ( 가 새지 않는다)', () => {
            expect(toOpenApiPath('/files/:path*').path).toBe('/files/{path}');
            const regex = toOpenApiPath('/api/:version([^/]+)/things');
            expect(regex.path).toBe('/api/{version}/things');
            expect(regex.parameters).toEqual([{ name: 'version', pattern: '[^/]+' }]);
        });
    });

    it('선택 그룹 {...} 의 중괄호는 경로에 남기지 않는다', () => {
        expect(toOpenApiPath('/files{/:name}')).toEqual({
            path: '/files/{name}',
            parameters: [{ name: 'name' }],
        });
    });
});
