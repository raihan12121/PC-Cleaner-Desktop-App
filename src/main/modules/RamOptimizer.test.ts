import { describe, expect, it, vi } from 'vitest';
import si from 'systeminformation';
import os from 'os';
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

let output = '';
vi.mock('child_process', () => ({
    execFile: vi.fn((_file, _args, callback) => {
        callback(null, { stdout: output }, '');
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

    it.each([
        [3, 0, true], [2, 4, true], [0, 3, false], [0, 0, false]
    ] as const)('reports %i successful and %i unsuccessful trims', async (succeeded, failed, success) => {
        const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
        try {
            output = JSON.stringify({ succeeded, failed });
            const result = await new RamOptimizer().clean();
            expect(result).toMatchObject({ success, itemsRemoved: succeeded, skippedCount: failed, bytesFreed: 0 });
            if (!success) expect(result.error).toBeTruthy();
        } finally {
            platform.mockRestore();
        }
    });

    it.each(['', '{}', '{"succeeded":-1,"failed":0}', '{"succeeded":"4","failed":1}'])(
        'rejects invalid process counts %s', async value => {
            const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
            try {
                output = value;
                expect((await new RamOptimizer().clean()).success).toBe(false);
            } finally {
                platform.mockRestore();
            }
        });

    it('does not claim a saving if the second measurement fails', async () => {
        const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
        try {
            output = JSON.stringify({ succeeded: 2, failed: 0 });
            const baseline = await si.mem();
            vi.mocked(si.mem).mockResolvedValueOnce(baseline).mockRejectedValueOnce(new Error('unavailable'));
            expect(await new RamOptimizer().clean()).toMatchObject({ success: true, itemsRemoved: 2, bytesFreed: 0 });
        } finally {
            platform.mockRestore();
        }
    });

    it('reports unsupported platforms', async () => {
        const platform = vi.spyOn(os, 'platform').mockReturnValue('linux');
        try {
            expect((await new RamOptimizer().clean()).error).toContain('only supported on Windows');
        } finally {
            platform.mockRestore();
        }
    });

    it('rollback throws appropriate error since RAM optimization cannot be reversed', async () => {
        const optimizer = new RamOptimizer();
        await expect(optimizer.rollback()).rejects.toThrow('RAM optimization cannot be rolled back.');
    });
});
