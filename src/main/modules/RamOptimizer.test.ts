import { describe, expect, it, vi } from 'vitest';
import { RamOptimizer } from './RamOptimizer';

vi.mock('systeminformation', () => ({
    default: {
        mem: vi.fn().mockResolvedValue({
            total: 16 * 1024 * 1024 * 1024,
            used: 8 * 1024 * 1024 * 1024,
            free: 8 * 1024 * 1024 * 1024,
            active: 8 * 1024 * 1024 * 1024
        })
    }
}));

vi.mock('child_process', () => ({
    execFile: vi.fn((_file, _args, callback) => {
        callback(null, '', '');
    })
}));

describe('RamOptimizer Module', () => {
    it('scans memory metrics and returns structured RAM usage item', async () => {
        const optimizer = new RamOptimizer();
        const result = await optimizer.scan();

        expect(result.items.length).toBe(1);
        expect(result.items[0].id).toBe('ram_usage');
        expect(result.items[0].category).toBe('Memory');
        expect(result.totalBytes).toBeGreaterThan(0);
        expect(result.items[0].metadata?.total).toBe(16 * 1024 * 1024 * 1024);
    });

    it('clean executes memory flush and reports results', async () => {
        const optimizer = new RamOptimizer();
        const result = await optimizer.clean();

        if (process.platform === 'win32') {
            expect(result.success).toBe(true);
            expect(result.itemsRemoved).toBe(1);
        } else {
            expect(result.success).toBe(false);
            expect(result.error).toContain('only supported on Windows');
        }
    });

    it('rollback throws appropriate error since RAM optimization cannot be reversed', async () => {
        const optimizer = new RamOptimizer();
        await expect(optimizer.rollback()).rejects.toThrow('RAM optimization cannot be rolled back.');
    });
});
