import { redactUrlSecrets, removeSensitiveInformation } from '@lib/http/errors/errorSanitizer';

it.each([
    'postgres://u:hunter2@h/db',
    'postgresql://u:hunter2@h/db',
    'mongodb+srv://u:hunter2@h/db',
    'rediss://u:hunter2@h',
])('연결 문자열 %s 을 가린다', (url) => {
    expect(removeSensitiveInformation(`connect ${url} failed`)).not.toContain('hunter2');
});

it('로그용 URL 에서 비밀 쿼리 값만 가린다', () => {
    expect(redactUrlSecrets('/reset?token=abc&page=2&api_key=k&access_token=z&flag')).toBe(
        '/reset?token=[REDACTED]&page=2&api_key=[REDACTED]&access_token=[REDACTED]&flag',
    );
    expect(redactUrlSecrets('/plain')).toBe('/plain');
});
