import { BaseModule, ScanItem, ScanResult, CleanResult } from './BaseModule';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { app } from 'electron';
import { assertSafeFile } from '../validation';
import { logRestorePoint } from '../database/queries';

export interface DuplicateCleanResult extends CleanResult {
    backupBytes: number;
    sourceBytesRemoved: number;
}

export class DuplicateFinder extends BaseModule {
    readonly moduleName = 'DuplicateFinder';

    private async getFileHash(filePath: string, algorithm: 'md5' | 'sha256' = 'md5'): Promise<string> {
        return new Promise((resolve, reject) => {
            const hash = crypto.createHash(algorithm);
            const stream = fs.createReadStream(filePath);

            stream.on('data', (data) => hash.update(data));
            stream.on('end', () => resolve(hash.digest('hex')));
            stream.on('error', (err) => {
                stream.destroy();
                reject(err);
            });
        });
    }

    private async walkDir(dir: string, maxDepth = 12, currentDepth = 0): Promise<string[]> {
        const files: string[] = [];
        if (currentDepth > maxDepth) return files;
        try {
            if (!fs.existsSync(dir)) return files;
            const entries = await fs.promises.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
                // Skip symlinks and directory junctions to prevent traversing outside target roots or infinite recursion
                if (entry.isSymbolicLink()) {
                    continue;
                }
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    files.push(...await this.walkDir(fullPath, maxDepth, currentDepth + 1));
                } else {
                    files.push(fullPath);
                }
            }
        } catch (e) {
            // Skip inaccessible folders
        }
        return files;
    }

    async scan(options?: { directory: string }): Promise<ScanResult> {
        // Default to the user's Downloads folder if none provided
        const targetDir = options?.directory || app.getPath('downloads');
        const allFiles = await this.walkDir(targetDir);

        // 1. Group by size first (fast)
        const sizeGroups = new Map<number, string[]>();
        for (const file of allFiles) {
            try {
                const stat = await fs.promises.stat(file);
                if (stat.size === 0) continue; // ignore empty files
                const group = sizeGroups.get(stat.size) || [];
                group.push(file);
                sizeGroups.set(stat.size, group);
            } catch (e) {
                // ignore
            }
        }

        // 2. Group by MD5 hash
        const md5Groups = new Map<string, string[]>();
        for (const files of sizeGroups.values()) {
            if (files.length < 2) continue; // Only hash if at least 2 files have same size

            for (const file of files) {
                try {
                    const hash = await this.getFileHash(file, 'md5');
                    const group = md5Groups.get(hash) || [];
                    group.push(file);
                    md5Groups.set(hash, group);
                } catch (e) {
                    // ignore
                }
            }
        }

        // 3. Final confirmation with SHA-256 for sets with >1 file
        const items: ScanItem[] = [];
        let totalBytes = 0;
        let groupId = 0;

        for (const files of md5Groups.values()) {
            if (files.length < 2) continue;

            const sha256Groups = new Map<string, string[]>();
            for (const file of files) {
                try {
                    const hash = await this.getFileHash(file, 'sha256');
                    const group = sha256Groups.get(hash) || [];
                    group.push(file);
                    sha256Groups.set(hash, group);
                } catch (e) {
                    // ignore
                }
            }

            for (const [digest, exactMatches] of sha256Groups) {
                if (exactMatches.length < 2) continue;
                groupId++;

                // Keep the first file (don't select it), mark others for deletion
                for (let i = 0; i < exactMatches.length; i++) {
                    const filePath = exactMatches[i];
                    try {
                        const stat = await fs.promises.stat(filePath);

                        if (i > 0) {
                            totalBytes += stat.size;
                        }

                        items.push({
                            id: Buffer.from(filePath).toString('base64'),
                            path: filePath,
                            name: path.basename(filePath),
                            size: stat.size,
                            category: `Duplicate Set ${groupId}`,
                            selected: i > 0, // Select all but the first one for deletion
                            metadata: { rootDir: targetDir, digest, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs }
                        });
                    } catch (e) {
                        // ignore
                    }
                }
            }
        }

        return { items, totalBytes };
    }

    private async unchanged(item: ScanItem, checkContent = true): Promise<boolean> {
        const meta = item.metadata;
        if (!meta?.digest || !meta.rootDir) return false;
        await assertSafeFile(item.path, meta.rootDir);
        const stat = await fs.promises.lstat(item.path);
        return stat.size === item.size && stat.mtimeMs === meta.mtimeMs &&
            stat.dev === meta.dev && stat.ino === meta.ino &&
            (!checkContent || await this.getFileHash(item.path, 'sha256') === meta.digest);
    }

    private cleaning = false;

    async clean(items: ScanItem[], options?: { scan: ScanItem[]; allowAll?: boolean }): Promise<DuplicateCleanResult> {
        if (this.cleaning) throw new Error('Duplicate cleanup is already running.');
        this.cleaning = true;
        try {
            return await this.removeVerified(items, options?.scan ?? [], options?.allowAll === true);
        } finally {
            this.cleaning = false;
        }
    }

    private async removeVerified(items: ScanItem[], scan: ScanItem[], allowAll: boolean): Promise<DuplicateCleanResult> {
        const selected = new Set(items.map(item => item.id));
        const groups = new Map<string, ScanItem[]>();
        for (const item of scan) {
            const group = groups.get(item.category) ?? [];
            group.push(item);
            groups.set(item.category, group);
        }
        let itemsRemoved = 0;
        let backupBytes = 0;
        let sourceBytesRemoved = 0;
        let skippedCount = 0;
        const removedItemIds: string[] = [];

        const restoreDir = path.join(app.getPath('userData'), 'restore', 'duplicates');
        if (!fs.existsSync(restoreDir)) {
            await fs.promises.mkdir(restoreDir, { recursive: true });
        }

        for (const item of items) {
            try {
                if (fs.existsSync(item.path)) {
                    const group = groups.get(item.category) ?? [];
                    const keeper = group.find(candidate => !selected.has(candidate.id));
                    if (group.length < 2 || (!keeper && !allowAll) || !await this.unchanged(item) ||
                        (keeper && (keeper.metadata.digest !== item.metadata.digest || !await this.unchanged(keeper)))) {
                        skippedCount++;
                        continue;
                    }

                    const fileId = `${Date.now()}_${crypto.randomUUID()}`;
                    const backupPath = path.join(restoreDir, `${fileId}_${item.name}`);
                    const metaPath = path.join(restoreDir, `${fileId}_${item.name}.meta.json`);

                    await fs.promises.copyFile(item.path, backupPath, fs.constants.COPYFILE_EXCL);
                    if (await this.getFileHash(backupPath, 'sha256') !== item.metadata.digest) {
                        await fs.promises.unlink(backupPath);
                        skippedCount++;
                        continue;
                    }
                    backupBytes += item.size;
                    await fs.promises.writeFile(metaPath, JSON.stringify({
                        originalPath: item.path,
                        name: item.name,
                        size: item.size,
                        timestamp: Date.now()
                    }, null, 2), 'utf8');

                    logRestorePoint({ module: this.moduleName, filePath: backupPath });

                    // The copy and metadata writes can take time. Recheck both paths before removal.
                    if ((keeper && !await this.unchanged(keeper)) || !await this.unchanged(item) ||
                        (keeper && !await this.unchanged(keeper, false)) || !await this.unchanged(item, false)) {
                        skippedCount++;
                        continue;
                    }
                    await fs.promises.unlink(item.path);
                    itemsRemoved++;
                    sourceBytesRemoved += item.size;
                    removedItemIds.push(item.id);
                } else {
                    skippedCount++;
                }
            } catch (e) {
                console.error(`Failed to delete duplicate ${item.path}:`, e);
                skippedCount++;
            }
        }

        return {
            itemsRemoved,
            // Recovery retains the data, even if moved across volumes.
            bytesFreed: 0,
            sourceBytesRemoved,
            backupBytes,
            skippedCount,
            removedItemIds,
            success: items.length === 0 || itemsRemoved > 0,
        };
    }

    async rollback(): Promise<void> {
        const restoreDir = path.join(app.getPath('userData'), 'restore', 'duplicates');
        if (!fs.existsSync(restoreDir)) {
            throw new Error('No duplicate backups found to restore.');
        }

        const entries = await fs.promises.readdir(restoreDir);
        const metaFiles = entries.filter(f => f.endsWith('.meta.json'));

        if (metaFiles.length === 0) {
            throw new Error('No duplicate restore points found.');
        }

        for (const metaFile of metaFiles) {
            try {
                const metaPath = path.join(restoreDir, metaFile);
                const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
                const backupFile = metaPath.replace(/\.meta\.json$/, '');

                if (fs.existsSync(backupFile) && meta.originalPath) {
                    const parentDir = path.dirname(meta.originalPath);
                    if (!fs.existsSync(parentDir)) {
                        await fs.promises.mkdir(parentDir, { recursive: true });
                    }

                    // Restore to original location if not currently existing
                    if (!fs.existsSync(meta.originalPath)) {
                        await fs.promises.copyFile(backupFile, meta.originalPath);
                        await fs.promises.unlink(backupFile).catch(() => { /* ignore */ });
                        await fs.promises.unlink(metaPath).catch(() => { /* ignore */ });
                    } else {
                        // Original file still exists; restore with a collision-free name so backup is never lost
                        const ext = path.extname(meta.originalPath);
                        const base = path.basename(meta.originalPath, ext);
                        const restoredPath = path.join(parentDir, `${base} (Restored Duplicate)${ext}`);
                        if (!fs.existsSync(restoredPath)) {
                            await fs.promises.copyFile(backupFile, restoredPath);
                            await fs.promises.unlink(backupFile).catch(() => { /* ignore */ });
                            await fs.promises.unlink(metaPath).catch(() => { /* ignore */ });
                        }
                    }
                }
            } catch (err) {
                console.warn(`Failed to restore duplicate backup ${metaFile}:`, err);
            }
        }
    }
}
