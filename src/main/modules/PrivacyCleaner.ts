import { BaseModule, ScanItem, ScanResult, CleanResult } from './BaseModule';
import fs from 'fs';
import path from 'path';
import os from 'os';
interface PrivacyTarget {
    id: string;
    name: string;
    path: string;
    category: 'OS Privacy' | 'Browser Privacy';
}

function pathKey(file: string): string {
    const resolved = path.resolve(file);
    return os.platform() === 'win32' ? resolved.toLowerCase() : resolved;
}

export class PrivacyCleaner extends BaseModule {
    readonly moduleName = 'PrivacyCleaner';

    private async targets(): Promise<PrivacyTarget[]> {
        const windows = os.platform() === 'win32';
        const home = os.homedir();
        const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
        const profiles = windows ? [
            ['Chrome', path.join(local, 'Google', 'Chrome', 'User Data', 'Default')],
            ['Edge', path.join(local, 'Microsoft', 'Edge', 'User Data', 'Default')],
            ['Brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default')]
        ] : [['Chrome', path.join(home, '.config', 'google-chrome', 'Default')]];
        const targets: PrivacyTarget[] = [];
        for (const [browser, profile] of profiles) {
            const id = browser.toLowerCase();
            targets.push({
                id: id + '_cookies', name: browser + ' Cookies',
                path: path.join(profile, 'Network', 'Cookies'), category: 'Browser Privacy'
            }, {
                id: id + '_history', name: browser + ' Browsing History',
                path: path.join(profile, 'History'), category: 'Browser Privacy'
            });
        }
        if (windows) {
            const recent = path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Recent');
            if (fs.existsSync(recent) && pathKey(await fs.promises.realpath(recent)) === pathKey(recent)) {
                for (const entry of await fs.promises.readdir(recent, { withFileTypes: true })) {
                    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.lnk')) continue;
                    targets.push({
                        id: 'recent_' + entry.name, name: 'Recent shortcut — ' + entry.name,
                        path: path.join(recent, entry.name), category: 'OS Privacy'
                    });
                }
            }
        }
        return targets;
    }

    async scan(): Promise<ScanResult> {
        const items: ScanItem[] = [];
        let totalBytes = 0;
        for (const target of await this.targets()) {
            try {
                const stat = await fs.promises.lstat(target.path);
                if (!stat.isFile() || pathKey(await fs.promises.realpath(target.path)) !== pathKey(target.path)) continue;
                items.push({
                    ...target, size: stat.size, selected: true,
                    metadata: { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs }
                });
                totalBytes += stat.size;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        }
        return { items, totalBytes };
    }

    async clean(items: ScanItem[]): Promise<CleanResult> {
        const removedItemIds: string[] = [];
        let bytesFreed = 0;
        let skippedCount = 0;
        const allowed = new Map((await this.targets()).map(target => [pathKey(target.path), target]));
        for (const item of items) {
            try {
                const target = allowed.get(pathKey(item.path));
                if (!target || target.id !== item.id || !item.selected ||
                    pathKey(await fs.promises.realpath(target.path)) !== pathKey(target.path)) {
                    skippedCount++;
                    continue;
                }
                // Preserve databases with outstanding SQLite state and all unrelated profile data.
                if (target.category === 'Browser Privacy' &&
                    ['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(target.path + suffix))) {
                    skippedCount++;
                    continue;
                }
                const stat = await fs.promises.lstat(target.path);
                if (!stat.isFile() || stat.dev !== item.metadata?.dev || stat.ino !== item.metadata?.ino ||
                    stat.mtimeMs !== item.metadata?.mtimeMs || stat.size !== item.size) {
                    skippedCount++;
                    continue;
                }
                await fs.promises.unlink(target.path);
                removedItemIds.push(item.id);
                bytesFreed += stat.size;
            } catch (e) {
                console.warn(`Could not clean privacy path ${item.path} (app may be open):`, e);
                skippedCount++;
            }
        }

        return {
            removedItemIds,
            itemsRemoved: removedItemIds.length,
            bytesFreed,
            skippedCount,
            success: items.length === 0 || removedItemIds.length > 0,
            error: !removedItemIds.length && skippedCount > 0 ? `${skippedCount} privacy item(s) could not be cleaned (close open browsers and try again).` : undefined
        };
    }

    async rollback(): Promise<void> {
        throw new Error('Privacy cleanup (browser history and cookies) cannot be rolled back.');
    }
}
