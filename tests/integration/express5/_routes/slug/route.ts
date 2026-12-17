import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: 슬러그 `'*'` 는 `/*wildcard` 다.
const router = new ExpressRouter();
router.GET_SLUG(['id', '*'], (req, res) => {
    res.json({ params: req.params });
});

export default router.build();
