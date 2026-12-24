import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((req, res) => {
    if (req.params.part === 'boom') throw new Error('boom');
    res.json({ from: 'raw-part', rest: req.params.rest, part: req.params.part });
});

export default router.build();
