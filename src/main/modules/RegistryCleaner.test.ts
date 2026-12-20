import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tempUserData = path.join(os.tmpdir(), `pc-cleaner-reg-test-${Date.now()}`);

vi.mock('electron', () => ({
    app: {
        getPath: (name: string) => {
            if (name === 'userData') return tempUserData;
            return os.tmpdir();
        }
    }
}));

let rows: unknown[] = [];
const execHistory: Array<{ file: string; args: string[] }> = [];
let mockExecError: ((file: string, args: string[]) => Error | null) | null = null;

vi.mock('child_process', () => ({
    execFile: (file: string, args: string[], callback: (err: Error | null, stdout: { stdout: string }, stderr: string) => void) => {
        execHistory.push({ file, args });
        const err = mockExecError ? mockExecError(file, args) : null;
        if (!err && args[0] === 'export') fs.writeFileSync(args[2], 'mock registry export');
        callback(err, { stdout: JSON.stringify(rows) }, '');
    }
}));

vi.mock('../database/queries', () => ({
    logRestorePoint: vi.fn().mockReturnValue(1)
}));

import { RegistryCleaner } from './RegistryCleaner';

describe('RegistryCleaner Module', () => {
    beforeEach(() => {
        rows = [];
        execHistory.length = 0;
        mockExecError = null;
        if (!fs.existsSync(tempUserData)) {
            fs.mkdirSync(tempUserData, { recursive: true });
        }
    });

    afterEach(() => {
        fs.rmSync(tempUserData, { recursive: true, force: true });
    });

    it('excludes uncertain installers and rechecks candidates before export', async () => {
        const dir = path.join(tempUserData, 'Example Software');
        const key = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Example';
        const row = { Path: key, DisplayName: 'Example', Location: dir, Command: '"' + path.join(dir, 'remove.exe') + '" /s' };
        const cleaner = new RegistryCleaner();
        for (const other of [
            { Command: 'MsiExec.exe /X {example}' }, { Command: '' }, { Command: 'remove.exe' },
            { Command: '"' + path.join(tempUserData, 'outside.exe') + '"' },
            { Location: path.join(dir, 'missing'), Command: '"' + path.join(dir, 'missing', 'app.exe') + '"' }
        ]) {
            rows = [{ ...row, ...other }];
            expect((await cleaner.scan()).items).toHaveLength(0);
        }
        rows = [row];
        const access = vi.spyOn(fs.promises, 'access').mockRejectedValueOnce(new Error('access denied'));
        expect((await cleaner.scan()).items).toHaveLength(0);
        access.mockRestore();
        const { items } = await cleaner.scan();
        expect(items).toHaveLength(1);
        expect(items[0].selected).toBe(false);
        fs.mkdirSync(dir);
        const result = await cleaner.clean([{ ...items[0], selected: true }]);
        expect(result.skippedCount).toBe(1);
        expect(execHistory.some(h => h.file === 'reg.exe')).toBe(false);
    });

    it('cleans multiple valid registry keys and groups them in a session backup with manifest', async () => {
        const cleaner = new RegistryCleaner();
        vi.spyOn(cleaner as any, 'isWindows').mockReturnValue(true);

        const items = [
            {
                id: 'reg_1',
                path: 'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AppOne',
                name: 'AppOne',
                size: 0,
                category: 'Orphaned Installers',
                selected: true
            },
            {
                id: 'reg_2',
                path: 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AppTwo',
                name: 'AppTwo',
                size: 0,
                category: 'Orphaned Installers',
                selected: true
            },
            {
                id: 'reg_3',
                path: 'HKEY_LOCAL_MACHINE\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AppThree',
                name: 'AppThree',
                size: 0,
                category: 'Orphaned Installers',
                selected: true
            }
        ];

        const candidates = items.map(i => ({ ...i, metadata: { evidence: i.name } }));
        vi.spyOn(cleaner, 'scan').mockResolvedValue({ items: candidates, totalBytes: 0 });
        const result = await cleaner.clean(candidates);
        expect(result.success).toBe(true);
        expect(result.itemsRemoved).toBe(3);

        const restoreDir = path.join(tempUserData, 'restore', 'registry');
        expect(fs.existsSync(restoreDir)).toBe(true);

        const sessionDirs = fs.readdirSync(restoreDir).filter(d => d.startsWith('session_'));
        expect(sessionDirs.length).toBe(1);

        const sessionPath = path.join(restoreDir, sessionDirs[0]);
        const manifestPath = path.join(sessionPath, 'manifest.json');
        expect(fs.existsSync(manifestPath)).toBe(true);

        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        expect(manifest.itemsCount).toBe(3);
    });

    it('skips empty, incomplete and invalid newer sessions when locating a backup', async () => {
        const root = path.join(tempUserData, 'restore', 'registry');
        for (const name of ['session_99', 'session_100', 'session_101', 'session_102_batch']) {
            const dir = path.join(root, name);
            fs.mkdirSync(dir, { recursive: true });
            if (name === 'session_100') continue;
            fs.writeFileSync(path.join(dir, 'reg_1.reg'), 'backup');
            if (name === 'session_101') fs.writeFileSync(path.join(dir, 'manifest.json'), '{');
            if (name === 'session_99') fs.writeFileSync(path.join(dir, 'manifest.json'),
                JSON.stringify({ itemsCount: 1, items: [{ id: 'reg_1' }] }));
        }
        await new RegistryCleaner().rollback();
        expect(execHistory.map(h => h.args[1])).toEqual([path.join(root, 'session_99', 'reg_1.reg')]);
    });

    it('restores only keys that were successfully deleted', async () => {
        const cleaner = new RegistryCleaner();
        const items = ['One', 'Two'].map((name, i) => ({
            id: 'reg_' + i, name, category: 'Orphaned Installers', size: 0, selected: true,
            path: 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + name,
            metadata: { evidence: name }
        }));
        vi.spyOn(cleaner, 'scan').mockResolvedValue({ items, totalBytes: 0 });
        mockExecError = (_, args) => args[0] === 'delete' && args[1].endsWith('Two') ? new Error('denied') : null;
        const result = await cleaner.clean(items);
        expect(result).toMatchObject({ itemsRemoved: 1, removedItemIds: ['reg_0'], skippedCount: 1 });
        expect(items.filter(i => !result.removedItemIds?.includes(i.id)).map(i => i.name)).toEqual(['Two']);
        expect((await cleaner.rollback()).restored).toBe(1);
        const imports = execHistory.filter(h => h.args[0] === 'import');
        expect(imports.map(h => path.basename(h.args[1]))).toEqual(['reg_0.reg']);
    });

    it('rollback restores ALL registry files within the latest session', async () => {
        const cleaner = new RegistryCleaner();
        vi.spyOn(cleaner as any, 'isWindows').mockReturnValue(true);

        const restoreDir = path.join(tempUserData, 'restore', 'registry');
        const sessionPath = path.join(restoreDir, 'session_1000');
        fs.mkdirSync(sessionPath, { recursive: true });

        // Simulate 3 exported registry files in the session
        fs.writeFileSync(path.join(sessionPath, 'reg_1.reg'), 'Windows Registry Editor Version 5.00');
        fs.writeFileSync(path.join(sessionPath, 'reg_2.reg'), 'Windows Registry Editor Version 5.00');
        fs.writeFileSync(path.join(sessionPath, 'reg_3.reg'), 'Windows Registry Editor Version 5.00');

        await cleaner.rollback();

        const importCalls = execHistory.filter(h => h.file === 'reg.exe' && h.args[0] === 'import');
        expect(importCalls.length).toBe(3);
    });

    it.each([1, 2])('reports %i failed registry imports and attempts every file', async count => {
        const dir = path.join(tempUserData, 'restore', 'registry', 'session_1000');
        fs.mkdirSync(dir, { recursive: true });
        for (const file of ['reg_1.reg', 'reg_2.reg']) fs.writeFileSync(path.join(dir, file), 'backup');
        mockExecError = (_, args) => count === 2 || args[1].endsWith('reg_1.reg') ? new Error('denied') : null;
        const result = new RegistryCleaner().rollback();
        if (count === 2) await expect(result).rejects.toThrow(/0 of 2.*denied/);
        else await expect(result).resolves.toMatchObject({
            total: 2, restored: 1, failures: [{ file: 'reg_1.reg', reason: 'Error: denied' }]
        });
        expect(execHistory).toHaveLength(2);
    });

    it('skips dangerous or invalid registry paths outside permitted uninstall keys', async () => {
        const cleaner = new RegistryCleaner();
        vi.spyOn(cleaner as any, 'isWindows').mockReturnValue(true);

        const maliciousItem = {
            id: 'bad_reg',
            path: 'HKEY_LOCAL_MACHINE\\System\\CurrentControlSet\\Services',
            name: 'Critical Service',
            size: 0,
            category: 'Orphaned Installers',
            selected: true
        };

        const result = await cleaner.clean([maliciousItem]);
        expect(result.itemsRemoved).toBe(0);
        expect(result.skippedCount).toBe(1);
    });

    it('aborts deletion of registry key if backup export fails', async () => {
        const cleaner = new RegistryCleaner();
        vi.spyOn(cleaner as any, 'isWindows').mockReturnValue(true);

        mockExecError = (file, args) => {
            if (file === 'reg.exe' && args[0] === 'export') {
                return new Error('Export failed due to disk permissions');
            }
            return null;
        };

        const item = {
            id: 'reg_fail_export',
            path: 'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SafeApp',
            name: 'SafeApp',
            size: 0,
            category: 'Orphaned Installers',
            selected: true
        };

        const candidate = { ...item, metadata: { evidence: item.name } };
        vi.spyOn(cleaner, 'scan').mockResolvedValue({ items: [candidate], totalBytes: 0 });
        const result = await cleaner.clean([candidate]);
        expect(execHistory.some(h => h.args[0] === 'export')).toBe(true);
        expect(result.itemsRemoved).toBe(0);
        expect(result.skippedCount).toBe(1);

        const deleteCalls = execHistory.filter(h => h.file === 'reg.exe' && h.args[0] === 'delete');
        expect(deleteCalls.length).toBe(0);
    });
});
