import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tempUserData = path.join(os.tmpdir(), `pc-cleaner-dup-test-${Date.now()}`);
const tempTargetDir = path.join(os.tmpdir(), `pc-cleaner-dup-target-${Date.now()}`);

vi.mock('electron', () => ({
    app: {
        getPath: (name: string) => {
            if (name === 'userData') return tempUserData;
            if (name === 'downloads') return tempTargetDir;
            return os.tmpdir();
        }
    }
}));

vi.mock('../database/queries', () => ({
    logRestorePoint: vi.fn().mockReturnValue(1)
}));

import { DuplicateFinder } from './DuplicateFinder';

async function scanPair(finder: DuplicateFinder, file: string) {
    fs.copyFileSync(file, path.join(tempTargetDir, 'keeper.txt'));
    return finder.scan({ directory: tempTargetDir });
}

describe('DuplicateFinder Module', () => {
    beforeEach(() => {
        fs.mkdirSync(tempUserData, { recursive: true });
        fs.mkdirSync(tempTargetDir, { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(tempUserData, { recursive: true, force: true });
        fs.rmSync(tempTargetDir, { recursive: true, force: true });
    });

    it.each(['changed', 'missing keeper', 'edited keeper', 'all copies', 'bad backup', 'approved all'])(
        'revalidates duplicates during cleanup (%s)', async scenario => {
            const finder = new DuplicateFinder();
            const file = path.join(tempTargetDir, 'a.txt');
            fs.writeFileSync(file, 'aaaa');
            const { items } = await scanPair(finder, file);
            const keeper = path.join(tempTargetDir, 'keeper.txt');
            if (scenario === 'changed') fs.writeFileSync(file, 'bbbb');
            if (scenario === 'missing keeper') fs.unlinkSync(keeper);
            if (scenario === 'edited keeper') fs.writeFileSync(keeper, 'bbbb');
            const approved = scenario === 'approved all';
            const selected = approved || scenario === 'all copies' ? items : items.filter(i => i.path === file);
            try {
                if (scenario === 'bad backup') {
                    vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (_, dst) => {
                        fs.writeFileSync(dst, 'xxxx');
                    });
                }
                const result = await finder.clean(selected, { scan: items, allowAll: approved });
                expect(result.itemsRemoved).toBe(approved ? 2 : 0);
                expect(fs.existsSync(file)).toBe(!approved);
            } finally {
                vi.restoreAllMocks();
            }
        });

    it('counts recovery storage separately from net savings', async () => {
        const file = path.join(tempTargetDir, 'copy.txt');
        fs.writeFileSync(file, '12345');
        const finder = new DuplicateFinder();
        const { items } = await scanPair(finder, file);
        const result = await finder.clean(items.filter(i => i.selected), { scan: items });
        expect(result).toMatchObject({ itemsRemoved: 1, bytesFreed: 0, backupBytes: 5, sourceBytesRemoved: 5 });
    });

    it('clean creates backup with metadata and unlinks original file', async () => {
        const testFile = path.join(tempTargetDir, 'duplicate_sample.txt');
        fs.writeFileSync(testFile, 'identical content for test');
        const finder = new DuplicateFinder();
        const { items } = await scanPair(finder, testFile);
        const scanItem = items.find(i => i.path === testFile);
        if (!scanItem) throw new Error('Expected scanned duplicate');
        const result = await finder.clean([scanItem], { scan: items });
        expect(result.success).toBe(true);
        expect(result.itemsRemoved).toBe(1);
        expect(result.removedItemIds).toContain(scanItem.id);
        expect(fs.existsSync(testFile)).toBe(false);

        const restoreDir = path.join(tempUserData, 'restore', 'duplicates');
        expect(fs.existsSync(restoreDir)).toBe(true);

        const metaFiles = fs.readdirSync(restoreDir).filter(f => f.endsWith('.meta.json'));
        expect(metaFiles.length).toBe(1);

        const meta = JSON.parse(fs.readFileSync(path.join(restoreDir, metaFiles[0]), 'utf8'));
        expect(meta.originalPath).toBe(testFile);
    });

    it('rollback restores the backed up duplicate file to its original path', async () => {
        const testFile = path.join(tempTargetDir, 'restore_me.txt');
        fs.writeFileSync(testFile, 'file content before clean');
        const finder = new DuplicateFinder();
        const { items } = await scanPair(finder, testFile);
        const scanItem = items.find(i => i.path === testFile);
        if (!scanItem) throw new Error('Expected scanned duplicate');
        await finder.clean([scanItem], { scan: items });
        expect(fs.existsSync(testFile)).toBe(false);

        // Rollback
        await finder.rollback();
        expect(fs.existsSync(testFile)).toBe(true);
        expect(fs.readFileSync(testFile, 'utf8')).toBe('file content before clean');
    });

    it('rollback preserves backup and restores with collision name when destination already exists', async () => {
        const testFile = path.join(tempTargetDir, 'collision_test.txt');
        fs.writeFileSync(testFile, 'initial duplicate content');
        const finder = new DuplicateFinder();
        const { items } = await scanPair(finder, testFile);
        const scanItem = items.find(i => i.path === testFile);
        if (!scanItem) throw new Error('Expected scanned duplicate');
        await finder.clean([scanItem], { scan: items });
        expect(fs.existsSync(testFile)).toBe(false);

        // Simulate user or process creating a new file at original path before rollback
        fs.writeFileSync(testFile, 'newly created conflicting file');

        // Rollback should restore as collision copy instead of silently deleting backup (BUG-02 fix)
        await finder.rollback();

        const restoredCopy = path.join(tempTargetDir, 'collision_test (Restored Duplicate).txt');
        expect(fs.existsSync(restoredCopy)).toBe(true);
        expect(fs.readFileSync(restoredCopy, 'utf8')).toBe('initial duplicate content');
        expect(fs.readFileSync(testFile, 'utf8')).toBe('newly created conflicting file');
    });

    it('restores only the requested session and keeps both conflicting names', async () => {
        const finder = new DuplicateFinder();
        const first = path.join(tempTargetDir, 'first.txt');
        const second = path.join(tempTargetDir, 'second.txt');
        const ids: string[] = [];
        for (const file of [first, second]) {
            fs.writeFileSync(file, 'data');
            const { items } = await scanPair(finder, file);
            await finder.clean(items.filter(i => i.path === file), { scan: items });
            const session = (await finder.listSessions()).find(s => !ids.includes(s.id));
            if (!session) throw new Error('Missing session');
            ids.push(session.id);
        }
        fs.writeFileSync(first, 'new');
        const other = path.join(tempTargetDir, 'first (Restored Duplicate).txt');
        fs.writeFileSync(other, 'other');
        const result = await finder.rollback(ids[0]);
        expect(result.restored).toEqual([path.join(tempTargetDir, 'first (Restored Duplicate 2).txt')]);
        expect(fs.readFileSync(first, 'utf8')).toBe('new');
        expect(fs.readFileSync(other, 'utf8')).toBe('other');
        expect(fs.existsSync(second)).toBe(false);
        expect((await finder.listSessions()).map(s => s.id)).toEqual([ids[1]]);
        await expect(finder.rollback(ids[0])).rejects.toThrow('No backups');
    });

    it('retains corrupted copies for retry and reports partial recovery', async () => {
        const finder = new DuplicateFinder();
        const file = path.join(tempTargetDir, 'sample.txt');
        fs.writeFileSync(file, 'data');
        const { items } = await scanPair(finder, file);
        await finder.clean(items, { scan: items, allowAll: true });
        const dir = path.join(tempUserData, 'restore', 'duplicates');
        const backup = path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('_0.bin')) ?? '');
        fs.writeFileSync(backup, 'oops');
        const result = await finder.rollback();
        expect(result.restored).toHaveLength(1);
        expect(result.failures[0]).toContain('verification failed');
        expect(fs.existsSync(backup)).toBe(true);
        expect((await finder.listSessions())[0].count).toBe(1);
    });

    it('supports legacy recovery copies without batching unrelated backups', async () => {
        const finder = new DuplicateFinder();
        const dir = path.join(tempUserData, 'restore', 'duplicates');
        fs.mkdirSync(dir, { recursive: true });
        for (const name of ['one', 'two']) {
            fs.writeFileSync(path.join(dir, name), 'data');
            fs.writeFileSync(path.join(dir, name + '.meta.json'), JSON.stringify({
                name, originalPath: path.join(tempTargetDir, name), size: 4
            }));
        }
        expect(await finder.listSessions()).toHaveLength(2);
        await finder.rollback('one.meta.json');
        expect(fs.readFileSync(path.join(tempTargetDir, 'one'), 'utf8')).toBe('data');
        expect(fs.existsSync(path.join(tempTargetDir, 'two'))).toBe(false);
    });

    it('scans and accurately groups identical files while selecting redundant copies', async () => {
        const file1 = path.join(tempTargetDir, 'copy1.txt');
        const file2 = path.join(tempTargetDir, 'copy2.txt');
        const fileUnique = path.join(tempTargetDir, 'unique.txt');

        fs.writeFileSync(file1, 'identical twin data');
        fs.writeFileSync(file2, 'identical twin data');
        fs.writeFileSync(fileUnique, 'completely different content');

        const finder = new DuplicateFinder();
        const scanResult = await finder.scan({ directory: tempTargetDir });

        expect(scanResult.items.length).toBe(2); // Only the 2 duplicate copies
        const selected = scanResult.items.filter(i => i.selected);
        const unselected = scanResult.items.filter(i => !i.selected);

        expect(selected.length).toBe(1); // One marked for deletion
        expect(unselected.length).toBe(1); // One preserved
        expect(scanResult.totalBytes).toBeGreaterThan(0);
    });
});
