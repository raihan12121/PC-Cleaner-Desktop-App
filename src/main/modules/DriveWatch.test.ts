import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DriveWatch } from './DriveWatch';
import type { ScanResult } from './BaseModule';

const tick = 300_000;
const readings = (...states: string[]): ScanResult => ({
    totalBytes: 0,
    items: states.map((healthStatus, i) => ({
        id: String(i), name: 'Disk ' + i, path: String(i), category: 'SMART', size: 0,
        selected: false, metadata: { healthStatus }
    }))
});

describe('Drive health notifications', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('checks all disks once per interval and alerts only on changes requiring attention', async () => {
        const scan = vi.fn()
            .mockResolvedValueOnce(readings('Healthy', 'Watch'))
            .mockResolvedValueOnce(readings('Healthy', 'Watch'))
            .mockResolvedValueOnce(readings('Unavailable', 'Failing'))
            .mockResolvedValueOnce(readings('Healthy', 'Unavailable'))
            .mockResolvedValueOnce(readings('Healthy', 'Failing'))
            .mockResolvedValueOnce(readings('Healthy', 'Healthy'))
            .mockResolvedValueOnce(readings('Watch', 'Watch'));
        const notify = vi.fn();
        const watch = new DriveWatch(scan, notify);
        expect(scan).not.toHaveBeenCalled();
        watch.setEnabled(true);
        watch.setEnabled(true);
        await vi.advanceTimersByTimeAsync(tick * 6);
        expect(scan).toHaveBeenCalledTimes(7);
        expect(notify.mock.calls).toEqual([
            ['Disk 1', 'Watch'], ['Disk 1', 'Failing'], ['Disk 0', 'Watch'], ['Disk 1', 'Watch']
        ]);
        watch.setEnabled(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not overlap slow polls or deliver stale notifications after disabling', async () => {
        let finish!: (result: ScanResult) => void;
        const scan = vi.fn(() => new Promise<ScanResult>(resolve => { finish = resolve; }));
        const notify = vi.fn();
        const watch = new DriveWatch(scan, notify);
        watch.setEnabled(true);
        await vi.advanceTimersByTimeAsync(tick * 2);
        expect(scan).toHaveBeenCalledTimes(1);
        watch.setEnabled(false);
        finish(readings('Failing'));
        await vi.advanceTimersByTimeAsync(tick);
        expect(notify).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('resumes on the next interval after a failed scan', async () => {
        const scan = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(readings('Failing'));
        const notify = vi.fn();
        const watch = new DriveWatch(scan, notify);
        watch.setEnabled(true);
        await vi.advanceTimersByTimeAsync(tick);
        expect(notify).toHaveBeenCalledOnce();
        watch.setEnabled(false);
    });
});
