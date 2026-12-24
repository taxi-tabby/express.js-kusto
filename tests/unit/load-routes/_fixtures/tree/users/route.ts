import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();

router.GET(
    (req, res) => {
        res.json({ from: 'users-manifest', id: req.params.id, trace: res.locals.trace });
    },
    { path: '/:id/manifest' },
);
router.GET(
    () => {
        throw new Error('boom');
    },
    { path: '/a/b/boom' },
);

export default router.build();
