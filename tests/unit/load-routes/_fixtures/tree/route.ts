import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((_req, res) => {
    res.json({ from: 'root' });
});
router.NOTFOUND((_req, res) => {
    res.status(404).json({ from: 'root-notfound' });
});

export default router.build();
