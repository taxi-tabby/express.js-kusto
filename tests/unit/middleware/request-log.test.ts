import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'events';
import express from 'express';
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

it('끝난 요청도 끊긴 요청도 그 요청의 비동기 컨텍스트에서 적는다', async () => {
    const store = new AsyncLocalStorage<string>();
    const lines: string[] = [];
    let logged = (): void => {};
    const spy = jest.spyOn(log, 'Footwalk').mockImplementation(((line: string) => {
        const outcome = /aborted|200/.exec(line)?.[0];
        lines.push(`${store.getStore()} ${outcome}`);
        logged();
        return log;
    }) as any);
    const app = express();
    app.use((req, _res, next) => store.run(req.path, next));
    app.use(defaultGlobalMiddleware());
    app.get('/done', (_req, res) => void res.send('ok'));
    const reached = new Promise<void>((resolve) => app.get('/hang', () => resolve()));
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        await (await fetch(`${url}/done`)).text();

        const aborted = new Promise<void>((resolve) => (logged = resolve));
        const client = http.get(`${url}/hang`).on('error', () => {});
        await reached;
        client.destroy();
        await aborted;
        expect(lines).toEqual(['/done 200', '/hang aborted']);
    } finally {
        spy.mockRestore();
        server.closeAllConnections();
        server.close();
    }
});

it('요청 줄의 비밀 쿼리 값을 가린다', () => {
    expect(logOf(true, 'finish')).toMatch(/ \/x\?token=\[REDACTED\] 200 \d+ms$/);
});
