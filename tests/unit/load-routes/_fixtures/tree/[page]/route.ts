import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((req, res) => {
    res.json({ from: 'page', page: req.params.page });
});

export default router.build();
