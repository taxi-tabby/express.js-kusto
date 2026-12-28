import { ExpressRouter } from '@lib/http/routing/expressRouter';

// Express 5 호환 픽스처: CRUD 가 query parser(extended) 로 filter/page/sort 를 받는지.
const router = new ExpressRouter();
router.CRUD('default' as any, 'User' as any, {
    except: [],
    allowedIncludes: 'all',
    allowedAttributes: 'all',
    serialize: 'all',
    serializeIncludes: 'all',
});

export default router.build();
