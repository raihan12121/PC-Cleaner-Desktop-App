import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS as channels } from './channels';
import { registerIpcHandlers } from './handlers';
import { DuplicateFinder } from '../modules/DuplicateFinder';
import { DiskCleaner } from '../modules/DiskCleaner';
import { runMaintenance } from '../maintenance';

const mocks = vi.hoisted(() => ({
    handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
    reset: vi.fn(),
    history: vi.fn(),
    cron: vi.fn()
}));

vi.mock('electron', () => ({
    ipcMain: { handle: mocks.handlers.set.bind(mocks.handlers), on: vi.fn() },
    BrowserWindow: { fromWebContents: () => ({}) }
}));
vi.mock('../database/db', () => ({
    resetDatabase: mocks.reset,
    getDb: () => ({ prepare: () => ({ all: () => [{ module: 'DiskCleaner', cron_expr: '0 2 * * *' }] }) })
}));
vi.mock('../database/queries', () => ({ markScheduleRun: vi.fn(), logScanResult: () => 7, logCleanHistory: mocks.history }));
vi.mock('node-cron', () => ({ validate: () => true, schedule: mocks.cron }));

function invoke(channel: string, ...args: unknown[]) {
    const handler = mocks.handlers.get(channel);
    if (!handler) throw new Error('Missing handler for ' + channel);
    return handler({ sender: {} }, ...args);
}

describe('Maintenance serialization', () => {
    beforeEach(() => {
        mocks.cron.mockClear();
        registerIpcHandlers();
    });

    it('finishes recovery and scheduled cleanup before resetting history', async () => {
        const order: string[] = [];
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        const restore = vi.spyOn(DuplicateFinder.prototype, 'rollback').mockImplementation(async () => {
            order.push('restore');
            await pending;
            order.push('restored');
            return { restored: [], failures: [], warnings: [] };
        });
        const scan = vi.spyOn(DiskCleaner.prototype, 'scan').mockImplementation(async () => {
            order.push('scheduled scan');
            return { items: [], totalBytes: 0 };
        });
        mocks.reset.mockImplementation(() => order.push('reset'));
        try {
            const recovery = invoke(channels.DUPLICATE_ROLLBACK, 'session');
            const scheduled = mocks.cron.mock.calls[0][1]();
            const reset = invoke(channels.DB_RESET);
            await new Promise(resolve => setImmediate(resolve));
            expect(order).toEqual(['restore']);
            release();
            await Promise.all([recovery, scheduled, reset]);
            expect(order).toEqual(['restore', 'restored', 'scheduled scan', 'reset']);
        } finally {
            release();
            restore.mockRestore();
            scan.mockRestore();
        }
    });

    it('keeps manual cleanup and its history write together, then invalidates stale scans', async () => {
        const scan = vi.spyOn(DiskCleaner.prototype, 'scan').mockResolvedValue({ items: [], totalBytes: 0 });
        const clean = vi.spyOn(DiskCleaner.prototype, 'clean').mockImplementation(async () => {
            await new Promise(resolve => setImmediate(resolve));
            return { success: true, itemsRemoved: 0, bytesFreed: 0, shredFailures: 0,
                shreddedCount: 0, recycleBinSkipped: false };
        });
        mocks.reset.mockClear();
        try {
            await invoke(channels.DISK_SCAN);
            const cleanup = invoke(channels.DISK_CLEAN, [], 7);
            const reset = invoke(channels.DB_RESET);
            const stale = invoke(channels.DISK_CLEAN, [], 7);
            await Promise.all([cleanup, reset]);
            expect(mocks.history).toHaveBeenCalledBefore(mocks.reset);
            await expect(stale).resolves.toMatchObject({ error: expect.stringContaining('expired') });
            expect(clean).toHaveBeenCalledTimes(1);
        } finally {
            scan.mockRestore();
            clean.mockRestore();
        }
    });

    it('rejects a mixed cleanup batch before deleting anything if selection is false or missing', async () => {
        const item = { id: 'a', name: 'a', path: 'a', size: 1, selected: true, category: 'Temp' };
        const other = { ...item, id: 'b', path: 'b' };
        const scan = vi.spyOn(DiskCleaner.prototype, 'scan').mockResolvedValue({ items: [item, other], totalBytes: 2 });
        const clean = vi.spyOn(DiskCleaner.prototype, 'clean').mockRejectedValue(new Error('Unexpected cleanup'));
        try {
            await invoke(channels.DISK_SCAN);
            for (const selected of [false, undefined]) {
                await expect(invoke(channels.DISK_CLEAN, [item, { ...other, selected }], 7))
                    .resolves.toMatchObject({ error: expect.stringContaining('explicitly selected') });
            }
            expect(clean).not.toHaveBeenCalled();
        } finally {
            scan.mockRestore();
            clean.mockRestore();
        }
    });

    it('expires idle scans at exactly 30 minutes and rejects replay of completed items', async () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
        const items = ['a', 'b', 'c'].map(id => ({ id, name: id, path: id, size: 1, selected: true, category: 'Temp' }));
        const scan = vi.spyOn(DiskCleaner.prototype, 'scan').mockResolvedValue({ items, totalBytes: 3 });
        const clean = vi.spyOn(DiskCleaner.prototype, 'clean').mockImplementation(async selection => ({
            success: true, itemsRemoved: 1, removedItemIds: [selection[0].id], bytesFreed: 1,
            shredFailures: 0, shreddedCount: 0, recycleBinSkipped: false
        }));
        try {
            await invoke(channels.DISK_SCAN);
            clock.mockReturnValue(1_799_999);
            await invoke(channels.DISK_CLEAN, items, 7);
            await expect(invoke(channels.DISK_CLEAN, [items[0]], 7)).resolves.toHaveProperty('error');
            await expect(invoke(channels.DISK_CLEAN, [items[1]], 7)).resolves.toMatchObject({ success: true });
            clock.mockReturnValue(1_800_000);
            await expect(invoke(channels.DISK_CLEAN, [items[2]], 7)).resolves.toMatchObject({ error: expect.stringContaining('expired') });
            expect(clean).toHaveBeenCalledTimes(2);
        } finally {
            clock.mockRestore();
            scan.mockRestore();
            clean.mockRestore();
        }
    });

    it('releases the next operation even when the previous one rejects', async () => {
        const first = runMaintenance(async () => { throw new Error('failed'); });
        const next = runMaintenance(() => 'ready');
        await expect(first).rejects.toThrow('failed');
        await expect(next).resolves.toBe('ready');
    });
});
