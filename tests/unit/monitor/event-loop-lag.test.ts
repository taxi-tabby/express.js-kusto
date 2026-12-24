import { createHistogram } from 'perf_hooks';
import { eventLoopLag } from '@lib/devtools/monitor/monitorSetup';

/** 표본(ms)은 monitorEventLoopDelay 처럼 타이머 주기까지 포함한 간격이다. */
const lagOf = (platform: NodeJS.Platform, ...samplesMs: number[]) => {
    const histogram = createHistogram();
    for (const ms of samplesMs) histogram.record(Math.round(ms * 1e6));
    return eventLoopLag(histogram, platform);
};

describe('monitor eventLoopLag', () => {
    it.each([
        ['linux', [20.1, 20.2, 20.3]],
        // 눈금 하나(15.6ms)만 기다리고 깬 표본이 섞여도 평균은 눈금 둘이다.
        ['win32', [15.6, 31, 31.4, 32.5]],
    ] as const)('한가한 서버는 0 에 가깝다: %s', (platform, samples) => {
        const { meanMs, maxMs } = lagOf(platform, ...samples);
        expect(meanMs).toBeGreaterThanOrEqual(0);
        expect(meanMs).toBeLessThan(2);
        expect(maxMs).toBeLessThan(2);
    });

    it('한 번 멈춘 시간은 최대값에 드러난다', () => {
        expect(lagOf('linux', 20, 20, 220).maxMs).toBeCloseTo(200, 0);
    });

    it.each(['linux', 'win32'] as const)('줄곧 막혀 있으면 지연이 보인다: %s', (platform) => {
        expect(lagOf(platform, 200, 200, 200).meanMs).toBeGreaterThan(150);
    });

    it('밀린 타이머가 곧바로 이어서 돌아도 음수가 되지 않는다', () => {
        expect(lagOf('linux', 1, 1, 1)).toEqual({ meanMs: 0, maxMs: 0 });
    });

    it('표본이 없으면 0', () => {
        expect(lagOf('linux')).toEqual({ meanMs: 0, maxMs: 0 });
    });
});
