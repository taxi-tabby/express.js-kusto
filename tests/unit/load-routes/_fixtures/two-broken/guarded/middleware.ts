// 폴더 가드 middleware.ts 가 싣다가 던진다 — 예전엔 빈 배열로 삼켜 가드 없이 라우트가 열렸다.
throw new Error('guard module failed to initialize');

export {};
