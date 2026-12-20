import { shell } from 'electron';
import fs from 'fs';
import path from 'path';

// Squirrel can leave a desktop or Start Menu link behind. Check ownership
// before removing a link, including links repaired by install-shortcuts.ps1.
export function removeInstalledShortcuts(executable: string, desktop: string, appData: string) {
    const versionDir = path.dirname(executable);
    const root = path.dirname(versionDir);
    if (!/^app-\d+\./i.test(path.basename(versionDir)) || path.basename(root).toLowerCase() !== 'pc_cleaner') return;
    const programs = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    const targets = [executable, path.join(root, 'PC Cleaner.exe'), path.join(root, 'Update.exe')]
        .map(file => path.resolve(file).toLowerCase());
    for (const folder of [desktop, programs, path.join(programs, 'Muhammad Raihan')]) {
        const link = path.join(folder, 'PC Cleaner.lnk');
        if (!fs.existsSync(link)) continue;
        try {
            const { target } = shell.readShortcutLink(link);
            if (targets.includes(path.resolve(target).toLowerCase())) fs.unlinkSync(link);
        } catch (error) {
            console.warn('Unable to remove application shortcut', error);
        }
    }
}
