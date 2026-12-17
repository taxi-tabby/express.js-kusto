import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: Core 는 query parser 를 'extended'(qs) 로 유지한다 — 중첩 객체·배열.
const router = new ExpressRouter();
router.GET((req, res) => {
    res.json({ query: req.query });
});

export default router.build();
