import { runMaintenance } from '../maintenance';
import { BaseModule, ScanResult, CleanResult } from './BaseModule';
import { DiskCleaner } from './DiskCleaner';
import { PrivacyCleaner } from './PrivacyCleaner';
import * as cron from 'node-cron';
import { getDb } from '../database/db';
import { logScanResult, logCleanHistory, markScheduleRun } from '../database/queries';

interface ScheduleRow {
    id: number;
    module: string;
    cron_expr: string;
    enabled: number;
    last_run?: string;
}

export class Scheduler extends BaseModule {
    readonly moduleName = 'Scheduler';
    private jobs: Map<string, cron.ScheduledTask> = new Map();

    private readonly pending = new Map<string, Promise<void>>();
    private generation = 0;

    private scheduleRun(module: string, generation: number): Promise<void> {
        if (generation !== this.generation) return Promise.resolve();
        const existing = this.pending.get(module);
        if (existing) return existing;
        const run = runMaintenance(async () => {
            // The schedule may have been disabled while another operation held the queue.
            if (generation === this.generation) await this.executeScheduledTask(module);
        }).finally(() => this.pending.delete(module));
        this.pending.set(module, run);
        return run;
    }

    dispose(): void {
        this.generation++;
        // Inline cron tasks unregister from node-cron's registry on destruction.
        for (const job of this.jobs.values()) job.destroy();
        this.jobs.clear();
    }

    // Load schedules from SQLite and start them
    public async loadSchedules(): Promise<void> {
        const db = getDb();
        const schedules = db.prepare('SELECT * FROM schedules WHERE enabled = 1').all() as ScheduleRow[];

        this.dispose();
        const generation = this.generation;

        for (const schedule of schedules) {
            if (!this.jobs.has(schedule.module) && cron.validate(schedule.cron_expr)) {
                const task = cron.schedule(schedule.cron_expr, () =>
                    this.scheduleRun(schedule.module, generation)
                );
                this.jobs.set(schedule.module, task);
            }
        }
    }

    private async executeScheduledTask(moduleName: string) {
        console.log(`[Scheduler] Executing scheduled task for ${moduleName}`);
        try {
            let cleaner: BaseModule | null = null;
            if (moduleName === 'DiskCleaner') cleaner = new DiskCleaner();
            if (moduleName === 'PrivacyCleaner') cleaner = new PrivacyCleaner();

            if (cleaner) {
                // Scheduled automatic cleanups exclude the Recycle Bin to prevent unexpected data loss
                const scan = await cleaner.scan({ excludeRecycleBin: true, scheduled: true });
                if (scan.items.length > 0) {
                    const scanId = logScanResult({
                        module: cleaner.moduleName,
                        itemsFound: scan.items.length,
                        bytesFreed: scan.totalBytes
                    });
                    const result = await cleaner.clean(scan.items, { excludeRecycleBin: true, scheduled: true });
                    logCleanHistory({
                        scanId,
                        itemsRemoved: result.itemsRemoved,
                        bytesFreed: result.bytesFreed
                    });
                    console.log(`[Scheduler] ${moduleName} freed ${(result.bytesFreed / 1024 / 1024).toFixed(2)} MB`);
                }
                markScheduleRun(moduleName);
            }
        } catch (e) {
            console.error(`[Scheduler] Failed to execute ${moduleName}`, e);
        }
    }

    async scan(): Promise<ScanResult> {
        const db = getDb();
        const schedules = db.prepare('SELECT * FROM schedules').all() as ScheduleRow[];

        return {
            items: schedules.map(s => ({
                id: `schedule_${s.id}`,
                name: `${s.module} Schedule`,
                path: s.cron_expr,
                size: 0,
                category: 'Schedules',
                selected: s.enabled === 1
            })),
            totalBytes: 0,
        };
    }

    async clean(): Promise<CleanResult> {
        // Treat clean as save / update
        throw new Error('Scheduler configuration is handled via dedicated DB_SAVE_SCHEDULE IPC channels in settings.');
    }

    async rollback(): Promise<void> {
        throw new Error('Scheduler changes are restored by updating the schedule.');
    }
}
