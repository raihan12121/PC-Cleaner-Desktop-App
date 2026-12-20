import { DriveWatch } from '../modules/DriveWatch';
import { runMaintenance } from '../maintenance';
import { ipcMain, Notification, BrowserWindow, nativeTheme, dialog, app } from 'electron';
import fs from 'fs';
import path from 'path';
import si from 'systeminformation';
import * as cron from 'node-cron';
import { IPC_CHANNELS } from './channels';
import { resetDatabase } from '../database/db';
import { DiskCleaner } from '../modules/DiskCleaner';
import { DuplicateFinder } from '../modules/DuplicateFinder';
import { RegistryCleaner } from '../modules/RegistryCleaner';
import { StartupManager } from '../modules/StartupManager';
import { RamOptimizer } from '../modules/RamOptimizer';
import { PrivacyCleaner } from '../modules/PrivacyCleaner';
import { DriveHealth } from '../modules/DriveHealth';
import { StorageManager } from '../modules/StorageManager';
import { ProcessManager } from '../modules/ProcessManager';
import { SystemSpecsManager } from '../modules/SystemSpecsManager';
import { Scheduler } from '../modules/Scheduler';
import { ScanItem } from '../modules/BaseModule';
import { getScanResults, getScanTimeline, getSchedules, deleteSchedule, logCleanHistory, logScanResult, saveSchedule } from '../database/queries';
import { assertExistingDirectory, assertScanId, assertScanItems } from '../validation';

const SCAN_TTL_MS = 30 * 60 * 1000;
const scanRegistry = new Map<number, { module: string; items: ScanItem[]; timestamp: number }>();
function registerScan(module: string, items: ScanItem[], scanId: number): void {
    const now = Date.now();
    for (const [id, scan] of scanRegistry.entries()) {
        if (now - scan.timestamp >= SCAN_TTL_MS) {
            scanRegistry.delete(id);
        }
    }
    scanRegistry.set(scanId, { module, items: items.map(item => ({ ...item })), timestamp: now });
    while (scanRegistry.size > 10) {
        const oldest = scanRegistry.keys().next().value;
        if (oldest !== undefined) scanRegistry.delete(oldest);
    }
}
function validateCleanup(module: string, items: unknown, scanId: unknown): ScanItem[] {
    assertScanItems(items); assertScanId(scanId);
    const scan = scanRegistry.get(scanId);
    if (scan && Date.now() - scan.timestamp >= SCAN_TTL_MS) {
        scanRegistry.delete(scanId);
        throw new Error('Scan has expired. Please scan again.');
    }
    if (!scan || scan.module !== module) throw new Error('Scan has expired. Please scan again.');
    const valid = new Map(scan.items.map(item => [item.id, item]));
    const verified: ScanItem[] = [];
    for (const item of items) {
        const original = valid.get(item.id);
        if (!original || original.path !== item.path || original.name !== item.name || original.category !== item.category) {
            throw new Error('Cleanup item was not produced by the requested scan.');
        }
        valid.delete(item.id);
        // Enforce verified metadata from original scan
        verified.push({
            ...original,
            selected: item.selected
        });
    }
    return verified;
}

function recordCleanup(scanId: unknown, result: import('../modules/BaseModule').CleanResult) {
    assertScanId(scanId);
    const scan = scanRegistry.get(scanId);
    if (scan) {
        const removed = new Set(result.removedItemIds);
        scan.items = scan.items.filter(item => !removed.has(item.id));
        if (!scan.items.length) scanRegistry.delete(scanId);
    }
    logCleanHistory({ scanId, itemsRemoved: result.itemsRemoved, bytesFreed: result.bytesFreed });
}

function handleMaintenance(channel: string, handler: Parameters<typeof ipcMain.handle>[1]) {
    ipcMain.handle(channel, (event, ...args) => runMaintenance(() => handler(event, ...args)));
}

export function registerIpcHandlers() {
    const scheduler = new Scheduler();
    const diskCleaner = new DiskCleaner(); const duplicateFinder = new DuplicateFinder();
    const registryCleaner = new RegistryCleaner(); const startupManager = new StartupManager();
    const ramOptimizer = new RamOptimizer(); const privacyCleaner = new PrivacyCleaner(); const driveHealth = new DriveHealth();
    const storageManager = new StorageManager(); const processManager = new ProcessManager(); const specsManager = new SystemSpecsManager();

    handleMaintenance(IPC_CHANNELS.DB_RESET, async event => {
        if (!BrowserWindow.fromWebContents(event.sender)) return { error: 'Window not found' };
        resetDatabase(); scanRegistry.clear(); return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.GET_VERSION, () => app.getVersion());
    ipcMain.on(IPC_CHANNELS.WINDOW_MINIMIZE, event => BrowserWindow.fromWebContents(event.sender)?.minimize());
    ipcMain.on(IPC_CHANNELS.WINDOW_MAXIMIZE, event => { const win = BrowserWindow.fromWebContents(event.sender); if (win?.isMaximized()) win.unmaximize(); else win?.maximize(); });
    ipcMain.on(IPC_CHANNELS.WINDOW_CLOSE, event => BrowserWindow.fromWebContents(event.sender)?.close());

    ipcMain.handle(IPC_CHANNELS.SYSTEM_INFO, async () => {
        try {
            const [cpu, osInfo, mem, disk, currentLoad] = await Promise.all([
                si.cpu(),
                si.osInfo(),
                si.mem(),
                si.fsSize(),
                si.currentLoad()
            ]);
            return { cpu: { ...cpu, currentLoad: currentLoad.currentLoad }, os: osInfo, mem, disk };
        } catch (e) {
            return { error: String(e) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.SYSTEM_PROCESSES, async () => { try { return await si.processes(); } catch (e) { return { error: String(e) }; } });
    ipcMain.handle(IPC_CHANNELS.DB_QUERY_TIMELINE, async () => { try { return getScanTimeline(); } catch (e) { return { error: String(e) }; } });
    ipcMain.handle(IPC_CHANNELS.DB_QUERY_SCANS, () => getScanResults());
    ipcMain.handle(IPC_CHANNELS.DB_QUERY_SCHEDULES, () => getSchedules());
    ipcMain.handle(IPC_CHANNELS.DB_SAVE_SCHEDULE, async (_, module: unknown, cronExpr: unknown, enabled: unknown) => {
        if (typeof module !== 'string' || !['DiskCleaner', 'PrivacyCleaner'].includes(module) || typeof cronExpr !== 'string' || !cron.validate(cronExpr) || typeof enabled !== 'boolean') return { error: 'Invalid schedule.' };
        const id = saveSchedule(module, cronExpr, enabled); await scheduler.loadSchedules(); return { success: true, id };
    });
    ipcMain.handle(IPC_CHANNELS.DB_DELETE_SCHEDULE, async (_, module: unknown) => { if (typeof module !== 'string' || !['DiskCleaner', 'PrivacyCleaner'].includes(module)) return { error: 'Invalid schedule.' }; deleteSchedule(module); await scheduler.loadSchedules(); return { success: true }; });

    ipcMain.handle(IPC_CHANNELS.DISK_SCAN, async () => { try { const result = await diskCleaner.scan(); const scanId = logScanResult({ module: diskCleaner.moduleName, itemsFound: result.items.length, bytesFreed: result.totalBytes }); registerScan(diskCleaner.moduleName, result.items, scanId); return { ...result, scanId }; } catch (e) { return { error: String(e) }; } });
    handleMaintenance(IPC_CHANNELS.DISK_CLEAN, async (event, items: unknown, scanId: unknown, options?: unknown) => {
        try {
            const cleanOptions = (options && typeof options === 'object') ? (options as { shred?: boolean }) : undefined;
            const validatedItems = validateCleanup(diskCleaner.moduleName, items, scanId);
            const result = await diskCleaner.clean(validatedItems, {
                shred: cleanOptions?.shred === true,
                confirmRecycleBin: async (count, bytes) => {
                    const win = BrowserWindow.fromWebContents(event.sender);
                    if (!win) return false;
                    const choice = await dialog.showMessageBox(win, {
                        type: 'warning', buttons: ['Keep items', 'Empty Recycle Bin'], defaultId: 0, cancelId: 0,
                        message: `Permanently delete all ${count.toLocaleString()} items in the Recycle Bin?`,
                        detail: `Current size is ${bytes.toLocaleString()} bytes. This empties the entire bin across all drives, including recently added items. It cannot be undone.`
                    });
                    return choice.response === 1;
                },
                onProgress: (progress) => {
                    if (!event.sender.isDestroyed()) {
                        event.sender.send(IPC_CHANNELS.CLEAN_PROGRESS, progress);
                    }
                }
            });
            recordCleanup(scanId, result);
            return result;
        } catch (e) {
            return { error: String(e) };
        }
    });
    ipcMain.handle(IPC_CHANNELS.DUPLICATE_SCAN, async (_, options: unknown) => { try { if (options !== undefined && (!options || typeof options !== 'object' || typeof (options as { directory?: unknown }).directory !== 'string')) return { error: 'Invalid duplicate scan options.' }; if (options && typeof (options as { directory?: unknown }).directory === 'string') assertExistingDirectory((options as { directory: string }).directory); const result = await duplicateFinder.scan(options as { directory: string } | undefined); const scanId = logScanResult({ module: duplicateFinder.moduleName, itemsFound: result.items.length, bytesFreed: 0 }); registerScan(duplicateFinder.moduleName, result.items, scanId); return { ...result, scanId }; } catch (e) { return { error: String(e) }; } });
    handleMaintenance(IPC_CHANNELS.DUPLICATE_CLEAN, async (_, items: unknown, scanId: unknown, allowAll: unknown) => {
        try {
            assertScanId(scanId);
            const selection = validateCleanup(duplicateFinder.moduleName, items, scanId);
            const scan = scanRegistry.get(scanId)?.items;
            if (!scan) throw new Error('Scan expired. Please scan again.');
            const ids = new Set(selection.map(item => item.id));
            const result = await duplicateFinder.clean(scan.filter(item => ids.has(item.id)), {
                scan, allowAll: allowAll === true
            });
            recordCleanup(scanId, result);
            return result;
        } catch (e) { return { error: String(e) }; }
    });
    handleMaintenance(IPC_CHANNELS.DUPLICATE_SESSIONS, () => duplicateFinder.listSessions());
    handleMaintenance(IPC_CHANNELS.DUPLICATE_ROLLBACK, async (_, id: unknown) => {
        if (typeof id !== 'string' || !id) return { error: 'Select a recovery session.' };
        try { return await duplicateFinder.rollback(id); } catch (e) { return { error: String(e) }; }
    });
    ipcMain.handle(IPC_CHANNELS.REGISTRY_SCAN, async () => { try { const result = await registryCleaner.scan(); const scanId = logScanResult({ module: registryCleaner.moduleName, itemsFound: result.items.length, bytesFreed: result.totalBytes }); registerScan(registryCleaner.moduleName, result.items, scanId); return { ...result, scanId }; } catch (e) { return { error: String(e) }; } });
    handleMaintenance(IPC_CHANNELS.REGISTRY_CLEAN, async (_, items: unknown, scanId: unknown) => { try { const result = await registryCleaner.clean(validateCleanup(registryCleaner.moduleName, items, scanId)); recordCleanup(scanId, result); return result; } catch (e) { return { error: String(e) }; } });
    handleMaintenance(IPC_CHANNELS.REGISTRY_ROLLBACK, async () => { try { return await registryCleaner.rollback(); } catch (e) { return { error: String(e) }; } });
    ipcMain.handle(IPC_CHANNELS.STARTUP_SCAN, async () => { try { const result = await startupManager.scan(); const scanId = logScanResult({ module: startupManager.moduleName, itemsFound: result.items.length, bytesFreed: result.totalBytes }); registerScan(startupManager.moduleName, result.items, scanId); return { ...result, scanId }; } catch (e) { return { error: String(e) }; } });
    handleMaintenance(IPC_CHANNELS.STARTUP_TOGGLE, async (_, items: unknown, scanId: unknown) => {
        try {
            assertScanId(scanId);
            const result = await startupManager.clean(validateCleanup(startupManager.moduleName, items, scanId));
            if (result.itemsRemoved) scanRegistry.delete(scanId);
            return result;
        } catch (e) { return { error: String(e) }; }
    });
    handleMaintenance(IPC_CHANNELS.STARTUP_ROLLBACK, async () => { try { await startupManager.rollback(); return { success: true }; } catch (e) { return { error: String(e) }; } });
    ipcMain.handle(IPC_CHANNELS.RAM_INFO, async () => { try { return await ramOptimizer.scan(); } catch (e) { return { error: String(e) }; } });
    ipcMain.handle(IPC_CHANNELS.RAM_OPTIMIZE, async () => { try { return await ramOptimizer.clean(); } catch (e) { return { error: String(e) }; } });
    ipcMain.handle(IPC_CHANNELS.PRIVACY_SCAN, async () => { try { const result = await privacyCleaner.scan(); const scanId = logScanResult({ module: privacyCleaner.moduleName, itemsFound: result.items.length, bytesFreed: result.totalBytes }); registerScan(privacyCleaner.moduleName, result.items, scanId); return { ...result, scanId }; } catch (e) { return { error: String(e) }; } });
    handleMaintenance(IPC_CHANNELS.PRIVACY_CLEAN, async (_, items: unknown, scanId: unknown) => { try { const result = await privacyCleaner.clean(validateCleanup(privacyCleaner.moduleName, items, scanId)); recordCleanup(scanId, result); return result; } catch (e) { return { error: String(e) }; } });
    const watch = new DriveWatch(() => driveHealth.scan(), (name, status) => {
        const notification = new Notification({
            title: status === 'Failing' ? 'Drive failure warning' : 'Drive health warning',
            body: `${name} needs attention. Review drive health in PC Cleaner.`
        });
        notification.once('failed', (_, reason) => console.warn('Drive notification failed', reason));
        notification.show();
    });
    ipcMain.handle(IPC_CHANNELS.DRIVE_WATCH, (_, enabled: unknown) => {
        if (typeof enabled !== 'boolean') return { error: 'Invalid drive watch preference.' };
        if (enabled && !Notification.isSupported()) return { error: 'Desktop notifications are unavailable.' };
        watch.setEnabled(enabled);
        return { success: true };
    });
    ipcMain.handle(IPC_CHANNELS.DRIVE_HEALTH, async () => { try { return await driveHealth.scan(); } catch (e) { return { error: String(e) }; } });
    ipcMain.handle(IPC_CHANNELS.THEME_SET, (_event, theme: 'dark' | 'light' | 'system') => {
        try {
            if (theme === 'dark' || theme === 'light' || theme === 'system') {
                nativeTheme.themeSource = theme;
                const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
                if (win) {
                    const isDark = theme === 'system' ? nativeTheme.shouldUseDarkColors : theme === 'dark';
                    win.setTitleBarOverlay({
                        color: isDark ? '#18181B' : '#F2F2F7',
                        symbolColor: isDark ? '#F5F5F7' : '#1C1C1E',
                        height: 40
                    });
                    win.setBackgroundColor(isDark ? '#121214' : '#F6F6F8');
                }
            }
            return { success: true };
        } catch (e) {
            return { error: String(e) };
        }
    });

    // Storage & Drive Management
    ipcMain.handle(IPC_CHANNELS.STORAGE_DRIVES_GET, async () => {
        try {
            return await storageManager.getDrives();
        } catch (e) {
            return { error: String(e) };
        }
    });

    ipcMain.handle(IPC_CHANNELS.STORAGE_DRIVE_OPEN, async (_event, targetPath: unknown) => {
        try {
            if (typeof targetPath !== 'string') return { error: 'Invalid path' };
            const resolved = path.resolve(targetPath);
            if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
                return { error: 'Target path is not an accessible directory.' };
            }
            await storageManager.openPath(resolved);
            return { success: true };
        } catch (e) {
            return { error: String(e) };
        }
    });

    ipcMain.handle(IPC_CHANNELS.STORAGE_LARGE_FILES_SCAN, async (_event, targetPath?: unknown, maxDepth?: unknown) => {
        try {
            const dir = typeof targetPath === 'string' && targetPath.trim() ? targetPath : 'C:\\';
            const depth = typeof maxDepth === 'number' && maxDepth > 0 && maxDepth <= 10 ? maxDepth : 6;
            return await storageManager.scanLargeFilesAndFolders(dir, depth);
        } catch (e) {
            return { error: String(e) };
        }
    });

    ipcMain.handle(IPC_CHANNELS.STORAGE_APPS_SCAN, async () => {
        try {
            return await storageManager.getInstalledApplications();
        } catch (e) {
            return { error: String(e) };
        }
    });

    ipcMain.handle(IPC_CHANNELS.STORAGE_ITEM_REVEAL, (_event, filePath: unknown) => {
        try {
            if (typeof filePath !== 'string') return { error: 'Invalid file path' };
            const ok = storageManager.revealInExplorer(filePath);
            return { success: ok };
        } catch (e) {
            return { error: String(e) };
        }
    });

    handleMaintenance(IPC_CHANNELS.STORAGE_ITEM_DELETE, async (_event, filePath: unknown) => {
        try {
            if (typeof filePath !== 'string') return { error: 'Invalid file path' };
            return await storageManager.deleteFile(filePath);
        } catch (e) {
            return { error: String(e) };
        }
    });

    // Running Applications & Task Management
    ipcMain.handle(IPC_CHANNELS.PROCESSES_GET, async () => {
        try {
            return await processManager.getProcesses();
        } catch (e) {
            return { error: String(e) };
        }
    });

    ipcMain.handle(IPC_CHANNELS.PROCESS_KILL, async (_event, pid: unknown, started: unknown, name: unknown) => {
        try {
            if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 4) return { error: 'Invalid process PID' };
            if (typeof started !== 'string' || typeof name !== 'string') return { error: 'Missing process identity.' };
            return await processManager.killProcess(pid, started, name);
        } catch (e) {
            return { error: String(e) };
        }
    });

    ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_FOLDER, async (event) => {
        try {
            const win = BrowserWindow.fromWebContents(event.sender);
            const result = win
                ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
                : await dialog.showOpenDialog({ properties: ['openDirectory'] });
            if (!result.canceled && result.filePaths.length > 0) {
                return { path: result.filePaths[0] };
            }
            return { canceled: true };
        } catch (e) {
            return { error: String(e) };
        }
    });

    // Comprehensive PC Specifications
    ipcMain.handle(IPC_CHANNELS.SPECS_GET, async () => {
        try {
            return await specsManager.getSpecs();
        } catch (e) {
            return { error: String(e) };
        }
    });

    void scheduler.loadSchedules();
    return () => {
        watch.setEnabled(false);
        scheduler.dispose();
    };
}
