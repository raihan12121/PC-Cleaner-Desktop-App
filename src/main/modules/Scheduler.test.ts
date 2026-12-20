import { describe, expect, it, vi, beforeEach } from 'vitest';
import * as cron from 'node-cron';
import { DiskCleaner } from './DiskCleaner';
import { runMaintenance } from '../maintenance';
import { Scheduler } from './Scheduler';

const mockDbAll = vi.fn();
vi.mock('../database/db', () => ({
    getDb: () => ({
        prepare: () => ({
            all: mockDbAll
        })
    })
}));

vi.mock('../database/queries', () => ({ markScheduleRun: vi.fn() }));

vi.mock('node-cron', () => ({
    validate: vi.fn((expr: string) => expr === '0 2 * * *'),
    schedule: vi.fn().mockReturnValue({
        destroy: vi.fn()
    })
}));

describe('Scheduler Module', () => {
    beforeEach(() => {
        mockDbAll.mockReset();
    });

    it('scans and returns current schedules from database', async () => {
        mockDbAll.mockReturnValue([
            { id: 1, module: 'DiskCleaner', cron_expr: '0 2 * * *', enabled: 1 }
        ]);

        const scheduler = new Scheduler();
        const result = await scheduler.scan();

        expect(result.items.length).toBe(1);
        expect(result.items[0].name).toBe('DiskCleaner Schedule');
        expect(result.items[0].path).toBe('0 2 * * *');
        expect(result.items[0].selected).toBe(true);
    });

    it('loadSchedules initializes cron jobs for enabled schedules', async () => {
        mockDbAll.mockReturnValue([
            { id: 1, module: 'DiskCleaner', cron_expr: '0 2 * * *', enabled: 1 }
        ]);

        const scheduler = new Scheduler();
        await expect(scheduler.loadSchedules()).resolves.toBeUndefined();
    });

    it('coalesces repeated ticks and skips queued work after disabling', async () => {
        const scheduler = new Scheduler();
        mockDbAll.mockReturnValue([{ module: 'DiskCleaner', cron_expr: '0 2 * * *' }]);
        const scan = vi.spyOn(DiskCleaner.prototype, 'scan').mockResolvedValue({ items: [], totalBytes: 0 });
        try {
            await scheduler.loadSchedules();
            const tick = vi.mocked(cron.schedule).mock.calls.at(-1)?.[1] as () => Promise<void>;
            const first = tick();
            expect(tick()).toBe(first);
            await first;
            expect(scan).toHaveBeenCalledOnce();
            await tick();
            expect(scan).toHaveBeenCalledTimes(2);
            const blocker = runMaintenance(() => new Promise<void>(resolve => setImmediate(resolve)));
            const queued = tick();
            mockDbAll.mockReturnValue([]);
            await scheduler.loadSchedules();
            await Promise.all([queued, blocker, tick()]);
            expect(scan).toHaveBeenCalledTimes(2);
        } finally {
            scan.mockRestore();
        }
    });

    it('destroys old tasks on reload and releases the final task once on shutdown', async () => {
        const scheduler = new Scheduler();
        const schedule = vi.mocked(cron.schedule);
        const job = { module: 'PrivacyCleaner', cron_expr: '0 2 * * *' };
        mockDbAll.mockReturnValue([job, job]);
        schedule.mockClear();
        await scheduler.loadSchedules();
        expect(schedule).toHaveBeenCalledOnce();
        const destroy = vi.mocked(schedule.mock.results[0].value.destroy);
        destroy.mockClear();
        await scheduler.loadSchedules();
        expect(destroy).toHaveBeenCalledOnce();
        scheduler.dispose();
        scheduler.dispose();
        expect(destroy).toHaveBeenCalledTimes(2);
    });

    it('clean and rollback throw configuration instructions', async () => {
        const scheduler = new Scheduler();
        await expect(scheduler.clean()).rejects.toThrow('Scheduler configuration is handled via dedicated DB_SAVE_SCHEDULE');
        await expect(scheduler.rollback()).rejects.toThrow('Scheduler changes are restored by updating the schedule.');
    });
});
