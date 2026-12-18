import {
    convertFolderToUrlSegment,
    convertToVirtualPath,
} from '@lib/http/routing/loadRoutes_V6_Clean';

describe('convertFolderToUrlSegment', () => {
    it('일반 폴더명일 때 그대로 반환한다', () => {
        expect(convertFolderToUrlSegment('users')).toBe('users');
    });

    it('[paramName] 패턴일 때 :paramName 으로 변환된다', () => {
        expect(convertFolderToUrlSegment('[userId]')).toBe(':userId');
    });

    it('[^paramName] 패턴일 때 한 세그먼트 :paramName 으로 변환된다 (Express 5 는 문자열 경로의 정규식을 거부)', () => {
        expect(convertFolderToUrlSegment('[^slug]')).toBe(':slug');
    });

    it('..[^paramName] 패턴일 때 Express 5 와일드카드 *paramName 으로 변환된다', () => {
        expect(convertFolderToUrlSegment('..[^path]')).toBe('*path');
    });

    it('빈 문자열이 들어올 때 빈 문자열을 반환한다', () => {
        expect(convertFolderToUrlSegment('')).toBe('');
    });

    it('대시/언더스코어 포함 폴더명일 때 그대로 반환한다', () => {
        expect(convertFolderToUrlSegment('user-profile')).toBe('user-profile');
        expect(convertFolderToUrlSegment('user_profile')).toBe('user_profile');
    });

    it('대괄호가 있지만 alphabetic 시작이 아닌 잘못된 패턴 [123] 일 때 :123 으로 변환된다', () => {
        expect(convertFolderToUrlSegment('[123]')).toBe(':123');
    });
});

describe('convertToVirtualPath (WEBPACK_BUILD=true)', () => {
    const ORIGINAL = process.env.WEBPACK_BUILD;
    beforeAll(() => {
        process.env.WEBPACK_BUILD = 'true';
    });
    afterAll(() => {
        if (ORIGINAL === undefined) delete process.env.WEBPACK_BUILD;
        else process.env.WEBPACK_BUILD = ORIGINAL;
    });

    describe('이미 가상 경로인 절대 경로는 app/src/routes 폴더명을 깎지 않는다', () => {
        it.each([
            ['/api/app/android/route.ts', '/api/app/android'],
            ['/src/route.ts', '/src'],
            ['/app/route.ts', '/app'],
            ['/route.ts', '/'],
            ['/routes/x/route.ts', '/routes/x'],
            ['/routes/x/middleware.ts', '/routes/x'],
            ['/middleware.ts', '/'],
            ['/users/[userId]/route.js', '/users/[userId]'],
        ])('%s -> %s', (input, expected) => {
            expect(convertToVirtualPath(input)).toBe(expected);
        });
    });

    describe('실제 파일 시스템 경로는 라우트 뿌리 이후만 남긴다', () => {
        it.each([
            ['C:/work/proj/src/app/routes/users/route.ts', '/users'],
            ['C:\\work\\proj\\src\\app\\routes\\a\\route.ts', '/a'],
            ['/home/u/proj/src/app/routes/a/b/route.ts', '/a/b'],
            ['/home/u/proj/src/app/routes/a/middleware.ts', '/a'],
        ])('%s -> %s', (input, expected) => {
            expect(convertToVirtualPath(input)).toBe(expected);
        });
    });
});
