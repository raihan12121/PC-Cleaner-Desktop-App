import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DiskCleaner } from './modules/DiskCleaner';

const bin = vi.hoisted(() => ({ paths: ['old'], clears: 0 }));
vi.mock('child_process', () => ({
    execFile: (_file: string, args: string[], done: (error: null, result: { stdout: string }) => void) => {
        if (args.some(arg => arg.startsWith('Clear-RecycleBin'))) bin.clears++;
        done(null, { stdout: JSON.stringify({ Count: bin.paths.length, Size: 10, Paths: bin.paths }) });
    }
}));

// Mock electron app.getPath
vi.mock('electron', () => ({
    app: {
        getPath: (name: string) => {
            if (name === 'temp') return os.tmpdir();
            return os.tmpdir();
        }
    }
}));

const temporaryPaths: string[] = [];
const day = 86400000;
beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-fixture-'));
    temporaryPaths.push(root);
    vi.spyOn(os, 'tmpdir').mockReturnValue(root);
    for (const key of ['SystemRoot', 'LOCALAPPDATA', 'ProgramData', 'TEMP', 'TMP']) vi.stubEnv(key, root);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * day);
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.all(temporaryPaths.splice(0).map(item => fs.promises.rm(item, { recursive: true, force: true }).catch(() => { /* ignore */ })));
});

describe('DiskCleaner Module', () => {
    it.each(['declined', 'confirmed', 'changed', 'scheduled', 'shred', 'unselected'])(
        'protects the Recycle Bin when %s', async mode => {
            vi.spyOn(os, 'platform').mockReturnValue('win32');
            bin.clears = 0;
            bin.paths = ['old'];
            const cleaner = new DiskCleaner();
            const item = (await cleaner.scan()).items.find(i => i.path === 'RecycleBin://');
            if (!item) throw new Error('Missing simulated Recycle Bin');
            expect(item.selected).toBe(false);
            item.selected = mode !== 'unselected';
            bin.paths = ['old', 'new'];
            const confirmRecycleBin = vi.fn(async () => {
                if (mode === 'changed') bin.paths = ['old', 'replacement'];
                return mode !== 'declined';
            });
            const result = await cleaner.clean([item], {
                scheduled: mode === 'scheduled', shred: mode === 'shred', confirmRecycleBin
            });
            if (['scheduled', 'shred', 'unselected'].includes(mode)) expect(confirmRecycleBin).not.toHaveBeenCalled();
            else expect(confirmRecycleBin).toHaveBeenCalledWith(2, 10);
            expect(bin.clears).toBe(mode === 'confirmed' ? 1 : 0);
            expect(result.itemsRemoved).toBe(bin.clears);
            expect(result.recycleBinSkipped).toBe(mode !== 'confirmed');
        });

    it('awaits pruning only emptied parents of removed files and protects the temp root', async () => {
        const root = os.tmpdir();
        const touched = path.join(root, 'cleaned');
        const unrelated = path.join(root, 'unrelated');
        const nested = path.join(root, 'busy', 'empty-child');
        for (const dir of [touched, unrelated, nested]) fs.mkdirSync(dir, { recursive: true });
        for (const dir of [root, touched, path.dirname(nested)]) fs.writeFileSync(path.join(dir, 'old.tmp'), 'x');
        const cleaner = new DiskCleaner();
        const { items } = await cleaner.scan({ excludeRecycleBin: true });
        const calls = vi.spyOn(fs.promises, 'rmdir');
        await cleaner.clean(items);
        expect(fs.existsSync(touched)).toBe(false);
        expect(fs.existsSync(unrelated)).toBe(true);
        expect(fs.existsSync(nested)).toBe(true);
        expect(calls.mock.calls.map(([dir]) => dir)).toEqual(expect.arrayContaining([touched, path.dirname(nested)]));
        expect(calls).toHaveBeenCalledTimes(2);
        calls.mockRestore();
    });

    it('enforces ages on scan and cleanup, skips lock files and rechecks changed files', async () => {
        const cleaner = new DiskCleaner();
        const target = path.join(os.tmpdir(), 'test.tmp');
        fs.writeFileSync(target, 'test');
        fs.writeFileSync(target + '.lock', 'active');
        const now = new Date().getTime();
        vi.mocked(Date.now).mockReturnValue(now);
        expect((await cleaner.scan({ excludeRecycleBin: true })).items).toHaveLength(0);
        vi.mocked(Date.now).mockReturnValue(now + 2 * day);
        const manual = await cleaner.scan({ excludeRecycleBin: true });
        expect(manual.items.map(i => i.path)).toEqual([target]);
        expect((await cleaner.scan({ excludeRecycleBin: true, scheduled: true })).items).toHaveLength(0);
        expect((await cleaner.clean(manual.items, { scheduled: true })).itemsRemoved).toBe(0);
        vi.mocked(Date.now).mockReturnValue(now + 8 * day);
        expect((await cleaner.scan({ excludeRecycleBin: true, scheduled: true })).items).toHaveLength(1);
        fs.utimesSync(target, new Date(now + day), new Date(now + day));
        expect((await cleaner.clean(manual.items)).itemsRemoved).toBe(0);
        expect(fs.existsSync(target)).toBe(true);
    });

    it('scans and locates junk files in temp directories', async () => {
        const testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pc-cleaner-disk-scan-'));
        temporaryPaths.push(testDir);

        const testFile1 = path.join(testDir, 'junk1.tmp');
        const testFile2 = path.join(testDir, 'junk2.tmp');
        await fs.promises.writeFile(testFile1, 'temporary content 1');
        await fs.promises.writeFile(testFile2, 'temporary content 2222');

        const cleaner = new DiskCleaner();
        const result = await cleaner.scan({ excludeRecycleBin: true });

        expect(result.items.length).toBeGreaterThan(0);
        expect(result.totalBytes).toBeGreaterThan(0);

        const foundFile1 = result.items.find(i => path.resolve(i.path) === path.resolve(testFile1));
        const foundFile2 = result.items.find(i => path.resolve(i.path) === path.resolve(testFile2));

        expect(foundFile1).toBeDefined();
        expect(foundFile2).toBeDefined();
    }, 15000);

    it.each(['zero write', 'open failure', 'replacement', 'complete'])('handles shredding with %s', async mode => {
        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'shred-test-'));
        temporaryPaths.push(dir);
        const file = path.join(dir, 'sample.tmp');
        fs.writeFileSync(file, 'test');
        const item = { id: 'test', name: 'sample.tmp', path: file, size: 4, selected: true, category: 'User Temp Files' };
        try {
            if (mode === 'zero write') {
                const handle = await fs.promises.open(file, 'r+');
                vi.spyOn(handle, 'write').mockResolvedValueOnce({ bytesWritten: 0, buffer: '' });
                vi.spyOn(fs.promises, 'open').mockResolvedValueOnce(handle);
            } else if (mode === 'replacement') {
                const other = path.join(dir, 'other.tmp');
                fs.writeFileSync(other, 'keep');
                const open = fs.promises.open.bind(fs.promises);
                vi.spyOn(fs.promises, 'open').mockImplementationOnce(async () => {
                    fs.renameSync(file, path.join(dir, 'original.tmp'));
                    fs.renameSync(other, file);
                    return open(file, 'r+');
                });
            } else if (mode === 'open failure') {
                vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(new Error('denied'));
            }
            const result = await new DiskCleaner().clean([item], { shred: true });
            const ok = mode === 'complete';
            expect(result).toMatchObject({ success: ok, shredFailures: ok ? 0 : 1,
                shreddedCount: ok ? 1 : 0, bytesFreed: ok ? 4 : 0, removedItemIds: ok ? ['test'] : [] });
            expect(fs.existsSync(file)).toBe(!ok);
            if (mode === 'replacement') expect(fs.readFileSync(file, 'utf8')).toBe('keep');
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('successfully deletes selected junk files from disk and returns removedItemIds', async () => {
        const testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pc-cleaner-disk-clean-'));
        temporaryPaths.push(testDir);

        const testFile = path.join(testDir, 'deleteme.tmp');
        await fs.promises.writeFile(testFile, 'junk data to clean');
        const stat = await fs.promises.stat(testFile);

        const cleaner = new DiskCleaner();
        const scanItem = {
            id: Buffer.from(testFile).toString('base64'),
            path: testFile,
            name: 'deleteme.tmp',
            size: stat.size,
            category: 'User Temp Files',
            selected: true,
            metadata: { rootDir: testDir }
        };

        expect(fs.existsSync(testFile)).toBe(true);

        const cleanResult = await cleaner.clean([scanItem], { shred: false });

        expect(cleanResult.success).toBe(true);
        expect(cleanResult.itemsRemoved).toBe(1);
        expect(cleanResult.bytesFreed).toBe(stat.size);
        expect(cleanResult.removedItemIds).toContain(scanItem.id);
        expect(fs.existsSync(testFile)).toBe(false);
    });

    it('handles locked files gracefully without failing the entire cleanup', async () => {
        const testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pc-cleaner-disk-lock-'));
        temporaryPaths.push(testDir);

        const safeFile = path.join(testDir, 'safe.tmp');
        await fs.promises.writeFile(safeFile, 'normal junk');
        const safeStat = await fs.promises.stat(safeFile);

        const cleaner = new DiskCleaner();
        const safeItem = {
            id: 'safe_item',
            path: safeFile,
            name: 'safe.tmp',
            size: safeStat.size,
            category: 'User Temp Files',
            selected: true,
            metadata: { rootDir: testDir }
        };

        const nonexistentItem = {
            id: 'nonexistent_item',
            path: path.join(testDir, 'does_not_exist.tmp'),
            name: 'does_not_exist.tmp',
            size: 500,
            category: 'User Temp Files',
            selected: true,
            metadata: { rootDir: testDir }
        };

        const cleanResult = await cleaner.clean([safeItem, nonexistentItem]);
        expect(cleanResult.success).toBe(true);
        expect(cleanResult.itemsRemoved).toBeGreaterThanOrEqual(1);
        expect(cleanResult.removedItemIds).toContain(safeItem.id);
        expect(fs.existsSync(safeFile)).toBe(false);
    });
});
