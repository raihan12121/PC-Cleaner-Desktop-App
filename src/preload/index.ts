import type { Args, RequestChannel, Result } from '../main/ipc/contract';
import type { CleanProgress } from '../main/modules/DiskCleaner';
import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../main/ipc/channels';

const requests = new Set<string>(Object.values(IPC_CHANNELS));
for (const channel of [IPC_CHANNELS.CLEAN_PROGRESS, IPC_CHANNELS.WINDOW_MINIMIZE,
    IPC_CHANNELS.WINDOW_MAXIMIZE, IPC_CHANNELS.WINDOW_CLOSE]) requests.delete(channel);

// Expose safe APIs to renderer
const api = {
    // Window controls
    minimize: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_MINIMIZE),
    maximize: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_MAXIMIZE),
    close: () => ipcRenderer.send(IPC_CHANNELS.WINDOW_CLOSE),

    // API calls mapped to IPC
    invoke: async <K extends RequestChannel>(channel: K, ...args: Args<K>): Promise<Result<K>> => {
        if (!requests.has(channel)) throw new Error(`Unauthorized IPC channel: ${channel}`);
        const reply = await ipcRenderer.invoke(channel, ...args);
        // A cleanup can report a warning alongside successful removals.
        if (reply?.error && !reply.itemsRemoved) throw new Error(reply.error);
        return reply;
    },

    on: (channel: typeof IPC_CHANNELS.CLEAN_PROGRESS, callback: (data: CleanProgress) => void) => {
        if (channel !== IPC_CHANNELS.CLEAN_PROGRESS) throw new Error('Unsupported IPC event');
        const subscription = (_event: Electron.IpcRendererEvent, data: CleanProgress) => callback(data);
        ipcRenderer.on(channel, subscription);
        return () => ipcRenderer.removeListener(channel, subscription);
    }
};

contextBridge.exposeInMainWorld('api', api);

export type ElectronApi = typeof api;
