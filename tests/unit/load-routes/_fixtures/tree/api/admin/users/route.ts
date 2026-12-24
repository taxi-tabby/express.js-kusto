import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((_req, res) => {
    res.json({ from: 'api-admin-users' });
});

export default router.build();
