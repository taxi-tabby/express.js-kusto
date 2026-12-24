import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((req, res) => {
    res.json({ from: 'wildcard', rest: req.params.rest });
});

export default router.build();
