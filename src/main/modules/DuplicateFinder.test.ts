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

describe('DuplicateFinder Module', () => {
    beforeEach(() => {
        fs.mkdirSync(tempUserData, { recursive: true });
        fs.mkdirSync(tempTargetDir, { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(tempUserData, { recursive: true, force: true });
        fs.rmSync(tempTargetDir, { recursive: true, force: true });
    });

    it('clean creates backup with metadata and unlinks original file', async () => {
        const testFile = path.join(tempTargetDir, 'duplicate_sample.txt');
        fs.writeFileSync(testFile, 'identical content for test');
        const stat = fs.statSync(testFile);

        const finder = new DuplicateFinder();
        const scanItem = {
            id: 'dup_1',
            name: 'duplicate_sample.txt',
            path: testFile,
            size: stat.size,
            category: 'Duplicate Set 1',
            selected: true,
            metadata: { rootDir: tempTargetDir }
        };

        const result = await finder.clean([scanItem]);
        expect(result.success).toBe(true);
        expect(result.itemsRemoved).toBe(1);
        expect(result.removedItemIds).toContain('dup_1');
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
        const stat = fs.statSync(testFile);

        const finder = new DuplicateFinder();
        const scanItem = {
            id: 'dup_restore_1',
            name: 'restore_me.txt',
            path: testFile,
            size: stat.size,
            category: 'Duplicate Set 1',
            selected: true,
            metadata: { rootDir: tempTargetDir }
        };

        // Clean to create backup
        await finder.clean([scanItem]);
        expect(fs.existsSync(testFile)).toBe(false);

        // Rollback
        await finder.rollback();
        expect(fs.existsSync(testFile)).toBe(true);
        expect(fs.readFileSync(testFile, 'utf8')).toBe('file content before clean');
    });

    it('rollback preserves backup and restores with collision name when destination already exists', async () => {
        const testFile = path.join(tempTargetDir, 'collision_test.txt');
        fs.writeFileSync(testFile, 'initial duplicate content');
        const stat = fs.statSync(testFile);

        const finder = new DuplicateFinder();
        const scanItem = {
            id: 'dup_collision_1',
            name: 'collision_test.txt',
            path: testFile,
            size: stat.size,
            category: 'Duplicate Set 1',
            selected: true,
            metadata: { rootDir: tempTargetDir }
        };

        // Clean creates backup and unlinks original
        await finder.clean([scanItem]);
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
