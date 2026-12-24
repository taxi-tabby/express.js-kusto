import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET((_req, res) => {
    res.json({ from: 'me', trace: res.locals.trace });
});
router.GET(
    () => {
        throw new Error('boom');
    },
    { path: '/boom' },
);

export default router.build();
