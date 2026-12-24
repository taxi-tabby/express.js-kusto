import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((req, res) => {
    res.json({ from: 'file-id', id: req.params.id });
});

export default router.build();
