import { IPC_CHANNELS } from '../main/ipc/channels';

export function readDriveWatch(): boolean {
    try {
        return localStorage.getItem('smart_alerts') !== 'false';
    } catch {
        return false;
    }
}

export async function applyDriveWatch(enabled: boolean): Promise<void> {
    const result = await window.api.invoke(IPC_CHANNELS.DRIVE_WATCH, enabled);
    if (!result?.success) throw new Error(result?.error || 'Could not update drive monitoring.');
}
