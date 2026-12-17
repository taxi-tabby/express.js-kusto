import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: `..[^path]` 폴더는 `*path` 와일드카드 — req.params.path 는 string[].
const router = new ExpressRouter();
router.GET((req, res) => {
    res.json({ path: req.params.path });
});

export default router.build();
