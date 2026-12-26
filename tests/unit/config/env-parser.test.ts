import { parseEnv } from '@lib/config/envParser';

/** 기대값은 예전에 쓰던 dotenv 16 의 결과다. 기존 `.env` 파일이 다르게 읽히면 안 된다. */
describe('parseEnv — dotenv 와 같은 문법', () => {
    it.each<[string, string, Record<string, string>]>([
        ['공백', ' A = 1 \n\tB=\t2\t', { A: '1', B: '2' }],
        ['빈 값은 다음 줄을 삼키지 않는다', 'A= \nB=2\nC=\nD=""', { A: '', B: '2', C: '', D: '' }],
        ['주석 처리한 줄', '# A=0\nA=1\n#B=2', { A: '1' }],
        ['줄 끝의 주석', 'A=foo # x\nB=foo#bar\nC="a # b" # x', { A: 'foo', B: 'foo', C: 'a # b' }],
        [
            '따옴표 세 가지',
            `A="it's"\nB='say "hi"'\nC=\`a"b'c\``,
            { A: "it's", B: 'say "hi"', C: `a"b'c` },
        ],
        [
            '큰따옴표에서만 \\n 과 \\r 을 바꾼다',
            `A="a\\nb\\r"\nB='a\\nb'\nC=a\\nb`,
            { A: 'a\nb\r', B: 'a\\nb', C: 'a\\nb' },
        ],
        [
            '여러 줄',
            'KEY="-----BEGIN\nabc\n-----END"\nB=2',
            { KEY: '-----BEGIN\nabc\n-----END', B: '2' },
        ],
        ['닫지 않은 따옴표는 그 줄까지다', `A="abc\nB=it's\nC=3`, { A: '"abc', B: "it's", C: '3' }],
        ['닫은 따옴표 뒤의 글자', 'A="x" y\nB=a"b"c', { A: '"x" y', B: 'a"b"c' }],
        ['이스케이프한 따옴표는 그대로 둔다', 'A="a\\"b"\nB=2', { A: 'a\\"b', B: '2' }],
        ['export 와 콜론', 'export A=1\nexport  B="2"\nC: 3\nD:4', { A: '1', B: '2', C: '3' }],
        ['BOM 과 CRLF, CR', '\uFEFFA=1\r\nB="x"\r\nC=3\rD=4', { A: '1', B: 'x', C: '3', D: '4' }],
        ['이름이 아닌 줄은 건너뛴다', 'JUNK\nA=1\n=2\na.b-c=3', { A: '1', 'a.b-c': '3' }],
        ['같은 이름은 마지막 것', 'A=1\nA=2', { A: '2' }],
        [
            'URL 과 JSON',
            'U=postgresql://u:p%23@h:1/d?x=y==\nJ=["a","b"]',
            { U: 'postgresql://u:p%23@h:1/d?x=y==', J: '["a","b"]' },
        ],
        ['변수를 펼치지 않는다', 'A=1\nB=$A ${A}', { A: '1', B: '$A ${A}' }],
        ['Object 의 이름', '__proto__=1\nconstructor=2', { constructor: '2' } as never],
    ])('%s', (_name, text, expected) => {
        expect(parseEnv(text)).toEqual(expected);
    });
});
