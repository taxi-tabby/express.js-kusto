/** 이름과 `=`. `이름: 값` 도 받는다. */
const NAME = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:\s)/gm;
/** 따옴표로 시작해 같은 따옴표로 끝나는 값. 뒤에는 주석만 올 수 있고, 줄을 넘어갈 수 있다. */
const QUOTED = /\s*((['"`])(?:\\\2|(?!\2)[^])*\2)\s*(?:#.*)?$/my;
const PLAIN = /[^#\n]*/y;

/**
 * `.env` 파일의 내용을 읽는다. 문법은 dotenv 16 과 같다.
 *
 * Node 의 `util.parseEnv` 를 쓰지 않는 이유: Node 20.19 는 주석 처리한 줄(`#B=2`)을 값으로 읽고, 24 는 빈 값
 * (`A= `)이 다음 줄을 삼킨다. 둘 다 오류 없이 설정이 바뀐다.
 */
export function parseEnv(content: string): Record<string, string> {
    const text = content.replace(/\r\n?/g, '\n');
    const result: Record<string, string> = {};
    NAME.lastIndex = 0;
    for (let name = NAME.exec(text); name; name = NAME.exec(text)) {
        QUOTED.lastIndex = PLAIN.lastIndex = NAME.lastIndex;
        const quoted = QUOTED.exec(text);
        const raw = (quoted?.[1] ?? PLAIN.exec(text)?.[0] ?? '').trim();
        NAME.lastIndex = quoted ? QUOTED.lastIndex : PLAIN.lastIndex;

        const value = raw.replace(/^(['"`])([^]*)\1$/, '$2');
        result[name[1]!] = raw.startsWith('"')
            ? value.replace(/\\n/g, '\n').replace(/\\r/g, '\r')
            : value;
    }
    return result;
}
