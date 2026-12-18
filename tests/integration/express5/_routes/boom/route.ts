import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: Express 5 의 res.status() 는 정수 100–999 가 아니면 던진다.
// 라이브러리가 붙인 이상한 status 가 전역 에러 핸들러를 깨뜨리면 안 된다.
const router = new ExpressRouter();
router.GET(() => {
    throw Object.assign(new Error('odd status'), { status: 'teapot' });
});
router.GET(
    () => {
        throw Object.assign(new Error('out of range'), { statusCode: 1200 });
    },
    { path: '/range' },
);

export default router.build();
