import { expect, it, vi } from 'vitest';
import type { ElectronApi } from './index';
import { IPC_CHANNELS as C } from '../main/ipc/channels';

const mocks = vi.hoisted(() => ({
    expose: vi.fn(), invoke: vi.fn(), on: vi.fn(), remove: vi.fn()
}));
vi.mock('electron', () => ({
    contextBridge: { exposeInMainWorld: mocks.expose },
    ipcRenderer: { invoke: mocks.invoke, on: mocks.on, removeListener: mocks.remove }
}));
import './index';

const api: ElectronApi = mocks.expose.mock.calls[0][1];

it('limits requests to invoke channels and enforces the argument contract', async () => {
    // @ts-expect-error Progress is a subscription, never an invocation.
    await expect(api.invoke(C.CLEAN_PROGRESS)).rejects.toThrow('Unauthorized');
    // @ts-expect-error Window controls use dedicated methods.
    await expect(api.invoke(C.WINDOW_CLOSE)).rejects.toThrow('Unauthorized');
    expect(mocks.invoke).not.toHaveBeenCalled();
    mocks.invoke.mockResolvedValueOnce({ success: true });
    await api.invoke(C.PROCESS_KILL, 123, 'start', 'app.exe');
    expect(mocks.invoke).toHaveBeenCalledWith(C.PROCESS_KILL, 123, 'start', 'app.exe');
});

it('rejects fatal errors and preserves partial cleanup outcomes', async () => {
    mocks.invoke.mockResolvedValueOnce({ error: 'expired' })
        .mockResolvedValueOnce({ itemsRemoved: 1, error: 'skipped 1' });
    await expect(api.invoke(C.DISK_CLEAN, [], 1)).rejects.toThrow('expired');
    await expect(api.invoke(C.REGISTRY_CLEAN, [], 2)).resolves.toMatchObject({ itemsRemoved: 1, error: 'skipped 1' });
});

it('passes progress without the Electron event and unregisters the same listener', () => {
    const callback = vi.fn();
    const unsubscribe = api.on(C.CLEAN_PROGRESS, callback);
    const listener = mocks.on.mock.calls[0][1];
    listener({ sender: 'private' }, { processed: 4 });
    expect(callback).toHaveBeenCalledWith({ processed: 4 });
    unsubscribe();
    expect(mocks.remove).toHaveBeenCalledWith(C.CLEAN_PROGRESS, listener);
    // @ts-expect-error Only progress events are exposed.
    expect(() => api.on(C.DB_RESET, callback)).toThrow('Unsupported IPC event');
});
