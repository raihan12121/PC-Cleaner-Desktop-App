import { expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({
    quit: vi.fn(),
    setAppUserModelId: vi.fn(),
    on: vi.fn(),
    whenReady: vi.fn(() => new Promise<void>(() => undefined))
}));

vi.mock('electron', () => ({ app }));
vi.mock('electron-squirrel-startup', () => ({ default: true }));
vi.mock('./database/db', () => ({ initDatabase: vi.fn() }));
vi.mock('./ipc/handlers', () => ({ registerIpcHandlers: vi.fn() }));

it('leaves shutdown to Squirrel until its shortcut command finishes', async () => {
    await import('./index');
    expect(app.quit).not.toHaveBeenCalled();
    expect(app.whenReady).not.toHaveBeenCalled();
    expect(app.on).not.toHaveBeenCalled();
});
