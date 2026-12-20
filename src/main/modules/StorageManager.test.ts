import { shell } from 'electron';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { hasAppName, describeVolume, StorageManager } from './StorageManager';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('electron', () => ({
    shell: {
        showItemInFolder: vi.fn(),
        openPath: vi.fn().mockResolvedValue('')
    }
}));

describe('StorageManager Module', () => {
    let storageManager: StorageManager;

    beforeEach(() => {
        storageManager = new StorageManager();
    });

    it('maps partitions by disk number, including zero and shared physical disks', () => {
        const disks = [
            { device: 'PHYSICALDRIVE2', name: 'Backup', type: 'HDD', smartStatus: 'Predicted Failure', temperature: 33 },
            { device: 'physicaldrive0', name: 'Boot', type: 'SSD', smartStatus: 'Ok', temperature: 40 }
        ];
        for (const letter of ['C', 'D']) {
            expect(describeVolume({ DriveLetter: letter, DiskNumber: 0, HealthStatus: 'Healthy' }, disks))
                .toMatchObject({ physicalDiskName: 'Boot', physicalDiskType: 'SSD', healthStatus: 'Healthy' });
        }
        expect(describeVolume({ DiskNumber: 2, HealthStatus: 'Healthy' }, disks))
            .toMatchObject({ physicalDiskName: 'Backup', physicalDiskType: 'HDD', healthStatus: 'Failing' });
        expect(describeVolume({ DiskNumber: 0, HealthStatus: 'Warning' }, disks).healthStatus).toBe('Watch');
    });

    it('leaves ambiguous or missing physical mappings unavailable', () => {
        const disk = { device: 'PHYSICALDRIVE0', name: 'Boot', type: 'SSD', smartStatus: 'Ok', temperature: 30 };
        for (const number of [null, undefined, 3, 0]) {
            expect(describeVolume({ DiskNumber: number, HealthStatus: 'Healthy' }, [disk, disk]))
                .toMatchObject({ physicalDiskName: 'Unknown disk', physicalDiskType: 'Unknown',
                    driveType: 'Unknown', healthStatus: 'Unavailable' });
        }
    });

    it('propagates Explorer error strings and accepts an empty success response', async () => {
        vi.mocked(shell.openPath).mockResolvedValueOnce('Access denied').mockResolvedValueOnce('');
        await expect(storageManager.openPath(os.tmpdir())).rejects.toThrow('Access denied');
        await expect(storageManager.openPath(os.tmpdir())).resolves.toBeUndefined();
    });

    it('only accepts installed app records with nonempty string names', () => {
        const records = [null, 'bad', {}, { name: 5 }, { name: ' ' }, { name: 'Editor' }];
        expect(records.filter(hasAppName)).toEqual([{ name: 'Editor' }]);
    });

    it('retrieves drive storage overview with formatted fields', async () => {
        const drives = await storageManager.getDrives();
        expect(Array.isArray(drives)).toBe(true);
        if (drives.length > 0) {
            const drive = drives[0];
            expect(drive).toHaveProperty('letter');
            expect(drive).toHaveProperty('totalBytes');
            expect(drive).toHaveProperty('usedBytes');
            expect(drive).toHaveProperty('freeBytes');
            expect(drive).toHaveProperty('usedPercentage');
            expect(drive.totalBytes).toBeGreaterThanOrEqual(drive.usedBytes);
        }
    }, 15000);

    it('scans large files and folders in a test directory and counts files accurately', async () => {
        const tempTestDir = path.join(os.tmpdir(), `pc-cleaner-storage-test-${Date.now()}`);
        fs.mkdirSync(tempTestDir, { recursive: true });

        const subDir = path.join(tempTestDir, 'SubFolder');
        fs.mkdirSync(subDir, { recursive: true });

        const sampleLargeFile = path.join(subDir, 'test-video.mp4');
        const sampleFile2 = path.join(subDir, 'test-file2.txt');
        const sampleFile3 = path.join(subDir, 'test-file3.txt');
        fs.writeFileSync(sampleLargeFile, Buffer.alloc(1024 * 1024 * 2, 'a')); // 2MB
        fs.writeFileSync(sampleFile2, 'sample text 2');
        fs.writeFileSync(sampleFile3, 'sample text 3');

        const result = await storageManager.scanLargeFilesAndFolders(tempTestDir, 4);

        expect(result.targetPath).toBe(path.resolve(tempTestDir));
        expect(result.totalScannedFiles).toBe(3);
        expect(result.topFiles.length).toBeGreaterThanOrEqual(1);
        expect(result.topFiles[0].category).toBe('Video');
        expect(result.topFiles[0].size).toBe(1024 * 1024 * 2);

        // Verify topFolders fileCount is accurately populated (BUG-04 regression test)
        expect(result.topFolders.length).toBe(1);
        expect(result.topFolders[0].fileCount).toBe(3);
        expect(result.topFolders[0].size).toBeGreaterThanOrEqual(1024 * 1024 * 2);

        // Cleanup
        fs.rmSync(tempTestDir, { recursive: true, force: true });
    });

    it('keeps the largest 50 even when a 9 MB file follows 50 tiny files', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-cleaner-ranking-'));
        try {
            for (let i = 0; i < 51; i++) fs.writeFileSync(path.join(dir, i + '.tmp'), 'x');
            const names = fs.readdirSync(dir);
            const last = path.join(dir, names[50]);
            fs.truncateSync(last, 9 * 1024 * 1024);
            const result = await storageManager.scanLargeFilesAndFolders(dir);
            expect(result.totalScannedFiles).toBe(51);
            expect(result.topFiles).toHaveLength(50);
            expect(result.topFiles[0].path).toBe(last);
            expect(result.topFiles[49].size).toBe(1);
            names.forEach((name, index) => fs.truncateSync(path.join(dir, name), index));
            const ranked = await storageManager.scanLargeFilesAndFolders(dir);
            expect(ranked.topFiles.map(file => file.size)).toEqual(Array.from({ length: 50 }, (_, i) => 50 - i));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('recalculates folder counts, bytes and rankings after a deletion and rescan', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-cleaner-rescan-'));
        try {
            const folder = path.join(root, 'files');
            fs.mkdirSync(folder);
            for (let i = 1; i <= 51; i++) fs.writeFileSync(path.join(folder, i + '.txt'), Buffer.alloc(i));
            const before = await storageManager.scanLargeFilesAndFolders(root);
            await storageManager.deleteFile(before.topFiles[0].path);
            const after = await storageManager.scanLargeFilesAndFolders(before.targetPath);
            expect(after.totalScannedFiles).toBe(50);
            expect(after.totalScannedBytes).toBe(1275);
            expect(after.topFolders[0]).toMatchObject({ fileCount: 50, size: 1275 });
            expect(after.topFiles).toHaveLength(50);
            expect(after.topFiles[0].size).toBe(50);
            expect(after.topFiles[49].size).toBe(1);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('safely deletes file and rejects directories and protected system paths', async () => {
        const tempTestDir = path.join(os.tmpdir(), `pc-cleaner-delete-test-${Date.now()}`);
        fs.mkdirSync(tempTestDir, { recursive: true });

        const testFile = path.join(tempTestDir, 'to-delete.tmp');
        fs.writeFileSync(testFile, 'hello storage cleaner');

        const deleteResult = await storageManager.deleteFile(testFile);
        expect(deleteResult.success).toBe(true);
        expect(deleteResult.bytesFreed).toBe(21);
        expect(fs.existsSync(testFile)).toBe(false);

        await expect(storageManager.deleteFile(tempTestDir)).rejects.toThrow(
            'Directories cannot be deleted via file cleaner.'
        );

        if (process.platform === 'win32') {
            const winSysFile = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
            if (fs.existsSync(winSysFile)) {
                await expect(storageManager.deleteFile(winSysFile)).rejects.toThrow(
                    'Protected system files cannot be deleted.'
                );
            }
        }

        fs.rmSync(tempTestDir, { recursive: true, force: true });
    });
});
