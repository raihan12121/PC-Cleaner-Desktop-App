import { expect, it, vi } from 'vitest';
import path from 'path';
import { removeInstalledShortcuts } from './shortcuts';

const mocks = vi.hoisted(() => ({ read: vi.fn(), remove: vi.fn() }));
vi.mock('electron', () => ({ shell: { readShortcutLink: mocks.read } }));
vi.mock('fs', () => ({ default: { existsSync: () => true, unlinkSync: mocks.remove } }));

it('removes only PC Cleaner links targeting this Squirrel installation', () => {
    const root = path.resolve('pc_cleaner');
    const exe = path.join(root, 'app-1.0.7', 'PC Cleaner.exe');
    mocks.read.mockReturnValueOnce({ target: path.join(root, 'Update.exe') })
        .mockReturnValueOnce({ target: path.resolve('Other', 'PC Cleaner.exe') })
        .mockReturnValueOnce({ target: exe });
    removeInstalledShortcuts(exe, 'Desktop', 'AppData');
    expect(mocks.remove).toHaveBeenCalledTimes(2);
    expect(mocks.remove).toHaveBeenCalledWith(path.join('Desktop', 'PC Cleaner.lnk'));
    expect(mocks.remove).not.toHaveBeenCalledWith(path.join('AppData', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'PC Cleaner.lnk'));
});
