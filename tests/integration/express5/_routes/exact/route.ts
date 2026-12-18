import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: `*_SLUG_VALIDATED_EXACT` 는 RegExp 경로를 그대로 쓴다(Express 5 도 허용).
const router = new ExpressRouter();
router.GET_SLUG_VALIDATED_EXACT(
    ['code'],
    {},
    { 200: { code: { type: 'string' } } },
    async (req) => ({
        code: String((req.params as Record<string, string>)[0]),
    }),
);

export default router.build();
