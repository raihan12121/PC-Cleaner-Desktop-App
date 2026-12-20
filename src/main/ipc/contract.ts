import type si from 'systeminformation';
import type { CleanResult, ScanItem, ScanResult } from '../modules/BaseModule';
import type { DiskCleaner } from '../modules/DiskCleaner';
import type { DriveHealth } from '../modules/DriveHealth';
import type { DuplicateCleanResult, DuplicateSession, DuplicateRestoreResult } from '../modules/DuplicateFinder';
import type { RegistryRestoreResult } from '../modules/RegistryCleaner';
import type { ProcessDetails } from '../modules/ProcessManager';
import type { DriveInfo, LargeSpaceResult, InstalledAppInfo } from '../modules/StorageManager';
import type { SystemSpecs } from '../modules/SystemSpecsManager';
import { IPC_CHANNELS as C } from './channels';

type Call<Result, Args extends unknown[] = []> = { result: Result; args: Args };
type Scan = ScanResult & { scanId: number };
type Selection = [items: ScanItem[], scanId: number];
type Status = { success: boolean; error?: string };
type Module = 'DiskCleaner' | 'PrivacyCleaner';
type Schedule = { id: number; module: Module; cron_expr: string; enabled: number; last_run: string | null };

interface Requests {
    [C.GET_VERSION]: Call<string>;
    [C.SYSTEM_INFO]: Call<{
        cpu: si.Systeminformation.CpuData & { currentLoad: number };
        os: si.Systeminformation.OsData;
        mem: si.Systeminformation.MemData;
        disk: si.Systeminformation.FsSizeData[];
    }>;
    [C.SYSTEM_PROCESSES]: Call<si.Systeminformation.ProcessesData>;
    [C.DB_QUERY_SCANS]: Call<{ id: number; module: string; timestamp: string; items_found: number; bytes_freed: number }[]>;
    [C.DB_QUERY_TIMELINE]: Call<{ date: string; saved: number }[]>;
    [C.DB_QUERY_SCHEDULES]: Call<Schedule[]>;
    [C.DB_SAVE_SCHEDULE]: Call<Status & { id: number }, [Module, string, boolean]>;
    [C.DB_DELETE_SCHEDULE]: Call<Status, [Module]>;
    [C.DB_RESET]: Call<Status>;
    [C.DISK_SCAN]: Call<Scan>;
    [C.DISK_CLEAN]: Call<Awaited<ReturnType<DiskCleaner['clean']>>, [...Selection, options?: { shred: boolean }]>;
    [C.DUPLICATE_SCAN]: Call<Scan, [options?: { directory: string }]>;
    [C.DUPLICATE_CLEAN]: Call<DuplicateCleanResult, [...Selection, allowAll: boolean]>;
    [C.DUPLICATE_SESSIONS]: Call<DuplicateSession[]>;
    [C.DUPLICATE_ROLLBACK]: Call<DuplicateRestoreResult, [string]>;
    [C.REGISTRY_SCAN]: Call<Scan>;
    [C.REGISTRY_CLEAN]: Call<CleanResult, Selection>;
    [C.REGISTRY_ROLLBACK]: Call<RegistryRestoreResult>;
    [C.STARTUP_SCAN]: Call<Scan>;
    [C.STARTUP_TOGGLE]: Call<CleanResult, Selection>;
    [C.STARTUP_ROLLBACK]: Call<Status>;
    [C.RAM_INFO]: Call<ScanResult>;
    [C.RAM_OPTIMIZE]: Call<CleanResult>;
    [C.PRIVACY_SCAN]: Call<Scan>;
    [C.PRIVACY_CLEAN]: Call<CleanResult, Selection>;
    [C.DRIVE_WATCH]: Call<Status, [boolean]>;
    [C.DRIVE_HEALTH]: Call<Awaited<ReturnType<DriveHealth['scan']>>>;
    [C.STORAGE_DRIVES_GET]: Call<DriveInfo[]>;
    [C.STORAGE_DRIVE_OPEN]: Call<Status, [string]>;
    [C.STORAGE_LARGE_FILES_SCAN]: Call<LargeSpaceResult, [string, number?]>;
    [C.STORAGE_APPS_SCAN]: Call<InstalledAppInfo[]>;
    [C.STORAGE_ITEM_REVEAL]: Call<Status, [string]>;
    [C.STORAGE_ITEM_DELETE]: Call<Status & { bytesFreed: number }, [string]>;
    [C.PROCESSES_GET]: Call<ProcessDetails[]>;
    [C.PROCESS_KILL]: Call<Status, [number, string, string]>;
    [C.SPECS_GET]: Call<SystemSpecs>;
    [C.THEME_SET]: Call<Status, ['light' | 'dark' | 'system']>;
    [C.DIALOG_SELECT_FOLDER]: Call<{ path?: string; canceled?: boolean }>;
}

export type RequestChannel = keyof Requests;
export type Args<K extends RequestChannel> = Requests[K]['args'];
export type Result<K extends RequestChannel> = Requests[K]['result'];
