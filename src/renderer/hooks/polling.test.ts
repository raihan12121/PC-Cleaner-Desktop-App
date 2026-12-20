import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPoller } from './polling';

describe('monitor refreshes', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('waits for a slow refresh and coalesces manual refreshes', async () => {
        let finish!: () => void;
        const load = vi.fn(async () => { await new Promise<void>(resolve => { finish = resolve; }); });
        const poller = createPoller(100, load);
        poller.start();
        await vi.advanceTimersByTimeAsync(500);
        await poller.refresh();
        await poller.refresh();
        expect(load).toHaveBeenCalledOnce();
        finish();
        await vi.advanceTimersByTimeAsync(1);
        expect(load).toHaveBeenCalledTimes(2);
        poller.stop();
        finish();
        await vi.advanceTimersByTimeAsync(500);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects stale data after a pause and permits a manual refresh while paused', async () => {
        const publish = vi.fn();
        const poller = createPoller(100, async current => {
            await new Promise(resolve => setTimeout(resolve, 20));
            if (current()) publish();
        });
        poller.start();
        await vi.advanceTimersByTimeAsync(5);
        poller.stop();
        await vi.advanceTimersByTimeAsync(100);
        expect(publish).not.toHaveBeenCalled();
        void poller.refresh();
        await vi.advanceTimersByTimeAsync(200);
        expect(publish).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('recovers after failure and discards a snapshot invalidated by End Task', async () => {
        vi.spyOn(console, 'error').mockImplementation((): void => undefined);
        const publish = vi.fn();
        const load = vi.fn(async (current: () => boolean) => {
            await new Promise(resolve => setTimeout(resolve, 20));
            if (current()) publish();
        }).mockRejectedValueOnce(new Error('temporary failure'));
        const poller = createPoller(100, load);
        poller.start();
        await vi.advanceTimersByTimeAsync(105);
        poller.invalidate();
        await vi.advanceTimersByTimeAsync(20);
        expect(publish).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(120);
        expect(publish).toHaveBeenCalledOnce();
        poller.stop();
    });
});
