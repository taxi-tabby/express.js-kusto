import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: NOTFOUND 는 마운트 루트(`/`)와 깊은 경로 모두를 잡는다.
const router = new ExpressRouter();
router.NOTFOUND((req, res) => {
    res.status(404).json({ notFound: true, url: req.originalUrl });
});

export default router.build();
