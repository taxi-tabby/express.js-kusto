import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: body-parser 가 돌지 않으면 req.body 는 undefined 다.
const router = new ExpressRouter();
router.POST_VALIDATED(
    { body: { name: { type: 'string', required: true } } },
    { 200: { ok: { type: 'boolean' } } },
    async () => ({ ok: true }),
);

export default router.build();
