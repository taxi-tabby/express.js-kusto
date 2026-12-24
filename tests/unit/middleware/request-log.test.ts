import { EventEmitter } from 'events';
import { log } from '@ext/winston';
import { defaultGlobalMiddleware } from '@lib/http/routing/globalMiddleware';

function logOf(headersSent: boolean, event: string): string {
    const spy = jest.spyOn(log, 'Footwalk').mockImplementation((() => log) as any);
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent });
    const requestLog = defaultGlobalMiddleware().at(-1)!;
    requestLog(
        { method: 'GET', originalUrl: '/x?token=abc', ip: '::1' } as any,
        res as any,
        () => {},
    );
    res.emit(event);
    const line = String(spy.mock.calls[0]![0]);
    spy.mockRestore();
    return line;
}

it('헤더를 보내기 전에 끊긴 요청에 200 을 적지 않는다', () => {
    expect(logOf(false, 'close')).toMatch(/ aborted \d+ms$/);
    expect(logOf(true, 'close')).toMatch(/ aborted:200 \d+ms$/);
});

it('요청 줄의 비밀 쿼리 값을 가린다', () => {
    expect(logOf(true, 'finish')).toMatch(/ \/x\?token=\[REDACTED\] 200 \d+ms$/);
});
