import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let tempLocalApp: string;
let tempRoaming: string;

vi.mock('os', async () => {
    const actual = await vi.importActual<typeof os>('os');
    return {
        ...actual,
        default: {
            ...actual,
            homedir: () => tempRoaming,
            platform: () => 'win32'
        },
        homedir: () => tempRoaming,
        platform: () => 'win32'
    };
});

import { PrivacyCleaner } from './PrivacyCleaner';

describe('PrivacyCleaner Module', () => {
    beforeEach(() => {
        // Windows TEMP can use an 8.3 alias. The cleaner requires canonical profile paths.
        const root = fs.realpathSync.native(os.tmpdir());
        tempLocalApp = fs.mkdtempSync(path.join(root, 'pc-cleaner-privacy-local-'));
        tempRoaming = fs.mkdtempSync(path.join(root, 'pc-cleaner-privacy-roam-'));
        vi.stubEnv('LOCALAPPDATA', tempLocalApp);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(tempLocalApp, { recursive: true, force: true });
        fs.rmSync(tempRoaming, { recursive: true, force: true });
    });

    it('uses canonical profile roots even when TEMP uses a short Windows path', async () => {
        for (const root of [tempLocalApp, tempRoaming]) {
            expect(await fs.promises.realpath(root)).toBe(root);
        }
    });

    it('cleans contents of Recent folder without deleting the Recent root directory itself', async () => {
        const recentDir = path.join(tempRoaming, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Recent');
        fs.mkdirSync(recentDir, { recursive: true });

        const shortcutFile1 = path.join(recentDir, 'doc1.lnk');
        const shortcutFile2 = path.join(recentDir, 'photo.lnk');
        fs.writeFileSync(shortcutFile1, 'shortcut data 1');
        fs.writeFileSync(shortcutFile2, 'shortcut data 2');

        const cleaner = new PrivacyCleaner();
        const nested = path.join(recentDir, 'AutomaticDestinations');
        fs.mkdirSync(nested);
        const preserved = [path.join(recentDir, 'desktop.ini'), path.join(nested, 'pinned.lnk')];
        for (const file of preserved) fs.writeFileSync(file, 'keep');
        const { items } = await cleaner.scan();
        expect(items).toHaveLength(2);
        const later = path.join(recentDir, 'later.lnk');
        fs.writeFileSync(later, 'keep');
        const result = await cleaner.clean(items);
        expect(result.success).toBe(true);
        expect(result.itemsRemoved).toBe(2);
        for (const file of [...preserved, later]) expect(fs.readFileSync(file, 'utf8')).toBe('keep');
        expect(fs.existsSync(recentDir)).toBe(true); // Root Recent directory must still exist
        expect(fs.existsSync(shortcutFile1)).toBe(false); // Interior file deleted
        expect(fs.existsSync(shortcutFile2)).toBe(false); // Interior file deleted
    });

    it('accepts paths regardless of drive letter casing on Windows', async () => {
        const chromeDir = path.join(tempLocalApp, 'Google', 'Chrome', 'User Data', 'Default', 'Network');
        fs.mkdirSync(chromeDir, { recursive: true });
        fs.writeFileSync(path.join(chromeDir, 'Cookies'), 'cookie data');

        const cleaner = new PrivacyCleaner();

        // Invert casing of first character (e.g. C: -> c: or d: -> D:)
        const alteredPath = chromeDir[0] === chromeDir[0].toLowerCase()
            ? chromeDir[0].toUpperCase() + chromeDir.slice(1)
            : chromeDir[0].toLowerCase() + chromeDir.slice(1);

        const unrelated = path.join(chromeDir, 'Network Persistent State');
        fs.writeFileSync(unrelated, 'keep');
        const { items } = await cleaner.scan();
        expect(items).toHaveLength(1);
        const result = await cleaner.clean([{ ...items[0], path: path.join(alteredPath, 'Cookies') }]);
        expect(fs.existsSync(path.join(chromeDir, 'Cookies'))).toBe(false);
        expect(fs.readFileSync(unrelated, 'utf8')).toBe('keep');
        expect(result.success).toBe(true);
        expect(result.itemsRemoved).toBe(1);
    });

    it('preserves active databases, directories and files changed after scanning', async () => {
        const profile = path.join(tempLocalApp, 'Microsoft', 'Edge', 'User Data', 'Default');
        const network = path.join(profile, 'Network');
        fs.mkdirSync(network, { recursive: true });
        const history = path.join(profile, 'History');
        const cookies = path.join(network, 'Cookies');
        fs.writeFileSync(history, 'history');
        fs.writeFileSync(cookies, 'cookie');
        const cleaner = new PrivacyCleaner();
        const { items } = await cleaner.scan();
        expect(items).toHaveLength(2);
        fs.writeFileSync(history + '-wal', 'pending');
        fs.writeFileSync(cookies, 'new cookie data');
        const result = await cleaner.clean([...items, { ...items[0], path: network }]);
        expect(result.skippedCount).toBe(3);
        expect(result.bytesFreed).toBe(0);
        expect(fs.readFileSync(cookies, 'utf8')).toBe('new cookie data');
        expect(fs.readFileSync(history, 'utf8')).toBe('history');
        expect(fs.existsSync(history + '-wal')).toBe(true);
    });

    it('returns removed IDs without a fatal IPC error for mixed results', async () => {
        const dir = path.join(tempRoaming, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Recent');
        fs.mkdirSync(dir, { recursive: true });
        const changed = path.join(dir, 'changed.lnk');
        fs.writeFileSync(changed, 'before');
        fs.writeFileSync(path.join(dir, 'ok.lnk'), 'ok');
        const cleaner = new PrivacyCleaner();
        const { items } = await cleaner.scan();
        fs.writeFileSync(changed, 'changed since scan');
        const result = await cleaner.clean(items);
        expect(result).toMatchObject({ success: true, removedItemIds: ['recent_ok.lnk'], skippedCount: 1, bytesFreed: 2 });
        expect(result.error).toBeUndefined();
        expect((await cleaner.clean(items.filter(i => i.path === changed))).error).toBeTruthy();
    });

    it('rejects unauthorized paths outside permitted privacy directories', async () => {
        const outsideDir = path.join(tempLocalApp, 'arbitrary_folder');
        fs.mkdirSync(outsideDir, { recursive: true });

        const cleaner = new PrivacyCleaner();
        const scanItem = {
            id: 'bad_path',
            name: 'Sensitive System Directory',
            path: outsideDir,
            size: 1000,
            category: 'OS Privacy',
            selected: true
        };

        const result = await cleaner.clean([scanItem]);
        expect(result.itemsRemoved).toBe(0);
        expect(result.skippedCount).toBe(1);
    });
});
