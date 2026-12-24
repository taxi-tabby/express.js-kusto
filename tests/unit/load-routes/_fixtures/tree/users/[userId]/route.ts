import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((req, res) => {
    res.json({ from: 'user-id', userId: req.params.userId });
});

export default router.build();
