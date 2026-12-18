import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();
router.GET((_req, res) => {
    res.json({ ok: true });
});

export default router.build();
