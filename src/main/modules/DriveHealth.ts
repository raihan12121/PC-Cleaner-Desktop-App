import { BaseModule, ScanItem, ScanResult, CleanResult } from './BaseModule';
import si from 'systeminformation';

export function assessDrive(raw: unknown, temperature?: number | null) {
    const status = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (['predicted failure', 'pred fail', 'failed', 'failing', 'bad', 'error', 'critical', 'unhealthy'].includes(status)) {
        return { healthStatus: 'Failing', healthScore: 20 };
    }
    if (['degraded', 'warning', 'caution'].includes(status) || (typeof temperature === 'number' && Number.isFinite(temperature) && temperature > 60)) {
        return { healthStatus: 'Watch', healthScore: 60 };
    }
    if (['ok', 'healthy', 'passed', 'verified'].includes(status)) {
        return { healthStatus: 'Healthy', healthScore: 100 };
    }
    return { healthStatus: 'Unavailable', healthScore: null };
}

export class DriveHealth extends BaseModule {
    readonly moduleName = 'DriveHealth';

    async scan(): Promise<ScanResult & { priorityDrive: ScanItem | null }> {
        const items: ScanItem[] = [];

        try {
            const diskLayout = await si.diskLayout();

            let idCounter = 1;
            for (const disk of diskLayout) {
                const { healthScore, healthStatus } = assessDrive(disk.smartStatus, disk.temperature);

                items.push({
                    id: `disk_${idCounter++}`,
                    name: `${disk.vendor || 'Drive'} (${disk.name || disk.device})`,
                    path: disk.device,
                    size: Math.max(0, disk.size || 0),
                    category: 'SMART Status',
                    selected: false,
                    metadata: {
                        type: disk.type,
                        interfaceType: disk.interfaceType,
                        healthScore,
                        healthStatus,
                        temperature: Number.isFinite(disk.temperature) ? `${disk.temperature}°C` : 'Unavailable'
                    }
                });
            }
        } catch (e) {
            console.error('DriveHealth scan failed:', e);
        }

        // Warnings outrank unavailable readings, which outrank confirmed healthy disks.
        const rank = (item: ScanItem): number => item.metadata?.healthScore ?? 80;
        const priorityDrive = items.reduce<ScanItem | null>((worst, item) =>
            !worst || rank(item) < rank(worst) ? item : worst, null);
        return { items, totalBytes: 0, priorityDrive };
    }

    async clean(): Promise<CleanResult> {
        throw new Error('DriveHealth module is read-only operations.');
    }

    async rollback(): Promise<void> {
        throw new Error('Drive health is read-only and cannot be rolled back.');
    }
}
