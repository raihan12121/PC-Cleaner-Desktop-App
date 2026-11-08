import { BaseModule, ScanItem, ScanResult, CleanResult } from './BaseModule';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { canonicalizePath } from '../validation';

export class PrivacyCleaner extends BaseModule {
    readonly moduleName = 'PrivacyCleaner';

    private async getDirectorySize(dir: string, maxDepth = 6, currentDepth = 0): Promise<number> {
        let size = 0;
        if (currentDepth > maxDepth) return size;
        try {
            if (!fs.existsSync(dir)) return size;
            const entries = await fs.promises.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isSymbolicLink()) continue;
                const fullPath = path.join(dir, entry.name);
                try {
                    if (entry.isDirectory()) {
                        size += await this.getDirectorySize(fullPath, maxDepth, currentDepth + 1);
                    } else {
                        const stat = await fs.promises.stat(fullPath);
                        size += stat.size;
                    }
                } catch { /* ignore */ }
            }
        } catch { /* ignore */ }
        return size;
    }

    private getAllowedRoots(): string[] {
        const isWin = os.platform() === 'win32';
        const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        const roots: string[] = [];

        if (isWin) {
            roots.push(
                path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Network'),
                path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'History'),
                path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'History-journal'),
                path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Visited Links'),
                path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'Network'),
                path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'History'),
                path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'History-journal'),
                path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'Visited Links'),
                path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'Network'),
                path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'History'),
                path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Recent')
            );
        } else {
            roots.push(
                path.join(os.homedir(), '.config', 'google-chrome', 'Default', 'Network'),
                path.join(os.homedir(), '.config', 'google-chrome', 'Default', 'History')
            );
        }

        return roots;
    }

    async scan(): Promise<ScanResult> {
        const items: ScanItem[] = [];
        const isWin = os.platform() === 'win32';
        let totalBytes = 0;

        const pathsToCheck: Array<{ id: string; name: string; path: string; category: string }> = [];

        if (isWin) {
            const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
            // Chrome
            pathsToCheck.push({ id: 'chrome_cookies', name: 'Chrome Cookies & Sessions', path: path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Network'), category: 'Browser Privacy' });
            pathsToCheck.push({ id: 'chrome_history', name: 'Chrome Browsing History', path: path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'History'), category: 'Browser Privacy' });
            // Edge
            pathsToCheck.push({ id: 'edge_cookies', name: 'Edge Cookies & Sessions', path: path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'Network'), category: 'Browser Privacy' });
            pathsToCheck.push({ id: 'edge_history', name: 'Edge Browsing History', path: path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'History'), category: 'Browser Privacy' });
            // Brave
            pathsToCheck.push({ id: 'brave_cookies', name: 'Brave Cookies & Sessions', path: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'Network'), category: 'Browser Privacy' });
            pathsToCheck.push({ id: 'brave_history', name: 'Brave Browsing History', path: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'History'), category: 'Browser Privacy' });
            // OS Recent
            pathsToCheck.push({ id: 'recent_docs', name: 'Recent Documents', path: path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Recent'), category: 'OS Privacy' });
        } else {
            pathsToCheck.push({ id: 'chrome_cookies', name: 'Chrome Cookies & Sessions', path: path.join(os.homedir(), '.config', 'google-chrome', 'Default', 'Network'), category: 'Browser Privacy' });
            pathsToCheck.push({ id: 'chrome_history', name: 'Chrome Browsing History', path: path.join(os.homedir(), '.config', 'google-chrome', 'Default', 'History'), category: 'Browser Privacy' });
        }

        for (const p of pathsToCheck) {
            if (fs.existsSync(p.path)) {
                let size = 0;
                try {
                    const stat = await fs.promises.stat(p.path);
                    if (stat.isDirectory()) {
                        size = await this.getDirectorySize(p.path);
                    } else {
                        size = stat.size;
                    }
                } catch {
                    size = 0;
                }

                items.push({
                    id: p.id,
                    name: p.name,
                    path: p.path,
                    size,
                    category: p.category,
                    selected: true
                });
                totalBytes += size;
            }
        }

        return { items, totalBytes };
    }

    async clean(items: ScanItem[]): Promise<CleanResult> {
        let itemsRemoved = 0;
        let bytesFreed = 0;
        let skippedCount = 0;

        const allowedRoots = this.getAllowedRoots();

        for (const item of items) {
            try {
                const normItem = canonicalizePath(item.path);
                const isAllowed = allowedRoots.some(root => canonicalizePath(root) === normItem);
                if (!isAllowed) throw new Error('Privacy path is not a recognized cleanup target.');

                if (!fs.existsSync(item.path)) {
                    skippedCount++;
                    continue;
                }

                // If cleaning Recent Documents, clean only the files INSIDE the directory,
                // do NOT delete the Recent folder itself to avoid breaking Explorer Quick Access
                if (path.basename(item.path).toLowerCase() === 'recent') {
                    const entries = await fs.promises.readdir(item.path, { withFileTypes: true });
                    let recentFreed = 0;
                    let recentFilesDeleted = 0;
                    for (const entry of entries) {
                        const full = path.join(item.path, entry.name);
                        try {
                            let fileSize = 0;
                            try {
                                const stat = await fs.promises.stat(full);
                                fileSize = stat.size;
                            } catch {
                                // stat error
                            }
                            if (entry.isDirectory()) {
                                await fs.promises.rm(full, { recursive: true, force: true });
                            } else {
                                await fs.promises.unlink(full);
                            }
                            recentFilesDeleted++;
                            recentFreed += fileSize;
                        } catch {
                            // File locked or in-use
                        }
                    }
                    if (recentFilesDeleted > 0 || entries.length === 0) {
                        itemsRemoved++;
                        bytesFreed += (recentFreed > 0 ? recentFreed : item.size);
                    } else {
                        skippedCount++;
                    }
                    continue;
                }

                // File vs Directory cleanup
                const stat = await fs.promises.stat(item.path);
                if (stat.isDirectory()) {
                    await fs.promises.rm(item.path, { recursive: true, force: true });
                } else {
                    await fs.promises.unlink(item.path);
                }
                itemsRemoved++;
                bytesFreed += item.size;
            } catch (e) {
                console.warn(`Could not clean privacy path ${item.path} (app may be open):`, e);
                skippedCount++;
            }
        }

        return {
            itemsRemoved,
            bytesFreed,
            skippedCount,
            success: items.length === 0 || itemsRemoved > 0,
            error: skippedCount > 0 ? `${skippedCount} privacy item(s) could not be cleaned (close open browsers and try again).` : undefined
        };
    }

    async rollback(): Promise<void> {
        throw new Error('Privacy cleanup (browser history and cookies) cannot be rolled back.');
    }
}
