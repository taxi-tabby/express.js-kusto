import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 4 경로 문법(선택 파라미터 `?`) — Express 5(path-to-regexp v8)는 등록 시점에 던진다.
const router = new ExpressRouter();
router.GET(
    (_req, res) => {
        res.json({ ok: true });
    },
    { path: '/:id?' },
);

export default router.build();
