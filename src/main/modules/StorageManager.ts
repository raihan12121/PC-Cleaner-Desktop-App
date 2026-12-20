import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import si from 'systeminformation';
import { shell } from 'electron';
import { isPathWithin } from '../validation';

import { assessDrive } from './DriveHealth';

export function hasAppName(item: unknown): item is Record<string, unknown> & { name: string } {
    return !!item && typeof item === 'object' && 'name' in item &&
        typeof item.name === 'string' && item.name.trim().length > 0;
}

interface Volume {
    DriveLetter?: string;
    FileSystemLabel?: string;
    DriveType?: string;
    HealthStatus?: string;
    DiskNumber?: number | null;
}

type PhysicalDisk = Pick<si.Systeminformation.DiskLayoutData, 'device' | 'name' | 'type' | 'smartStatus' | 'temperature'>;

export function describeVolume(volume: Volume, disks: PhysicalDisk[]) {
    const matches = disks.filter(disk => {
        const number = /physicaldrive(\d+)$/i.exec(disk.device?.trim())?.[1];
        return number !== undefined && Number(number) === volume.DiskNumber;
    });
    const disk = matches.length === 1 ? matches[0] : undefined;
    const smart = assessDrive(disk?.smartStatus, disk?.temperature);
    const volumeHealth = volume.HealthStatus;
    const healthStatus = smart.healthStatus === 'Failing' || volumeHealth === 'Unhealthy' ? 'Failing'
        : smart.healthStatus === 'Watch' || volumeHealth === 'Warning' ? 'Watch'
        : smart.healthStatus === 'Healthy' && volumeHealth === 'Healthy' ? 'Healthy' : 'Unavailable';
    return {
        healthStatus,
        driveType: volume.DriveType || 'Unknown',
        physicalDiskName: disk?.name || 'Unknown disk',
        physicalDiskType: disk?.type || 'Unknown'
    };
}

export interface DriveInfo {
    letter: string;
    mount: string;
    label: string;
    fsType: string;
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
    usedPercentage: number;
    healthStatus: string;
    driveType: string;
    physicalDiskName?: string;
    physicalDiskType?: string;
}

export interface LargeFileInfo {
    id: string;
    path: string;
    name: string;
    size: number;
    extension: string;
    category: 'Video' | 'Archive' | 'Disk Image' | 'Document' | 'Executable' | 'Audio' | 'Other';
    modifiedTime: string;
}

export interface FolderSizeInfo {
    path: string;
    name: string;
    size: number;
    fileCount: number;
}

export interface LargeSpaceResult {
    targetPath: string;
    totalScannedFiles: number;
    totalScannedBytes: number;
    topFiles: LargeFileInfo[];
    topFolders: FolderSizeInfo[];
}

export interface InstalledAppInfo {
    id: string;
    name: string;
    version: string;
    publisher: string;
    location: string;
    size: number;
    installDate: string;
}

export class StorageManager {
    /**
     * Retrieve all mounted drives with storage usage, labels, and health status
     */
    async getDrives(): Promise<DriveInfo[]> {
        const [fsList, diskLayout] = await Promise.all([
            si.fsSize().catch((): si.Systeminformation.FsSizeData[] => []),
            si.diskLayout().catch((): si.Systeminformation.DiskLayoutData[] => [])
        ]);

        const volumeMap: Record<string, Volume> = {};

        if (process.platform === 'win32') {
            try {
                const psOutput = await new Promise<Volume[]>((resolve) => {
                    execFile(
                        'powershell.exe',
                        [
                            '-NoProfile',
                            '-NonInteractive',
                            '-Command',
                            `$parts = @(Get-Partition -ErrorAction SilentlyContinue)
Get-Volume | Where-Object DriveLetter | ForEach-Object {
    $letter = [string]$_.DriveLetter
    $numbers = @($parts | Where-Object { [string]$_.DriveLetter -eq $letter } | Select-Object -ExpandProperty DiskNumber -Unique)
    [PSCustomObject]@{
        DriveLetter = $letter
        FileSystemLabel = $_.FileSystemLabel
        HealthStatus = [string]$_.HealthStatus
        DriveType = [string]$_.DriveType
        DiskNumber = if ($numbers.Count -eq 1) { $numbers[0] } else { $null }
    }
} | ConvertTo-Json -Compress`
                        ],
                        { timeout: 5000 },
                        (err, stdout) => {
                            if (err || !stdout) {
                                resolve([]);
                                return;
                            }
                            try {
                                const parsed = JSON.parse(stdout);
                                resolve(Array.isArray(parsed) ? parsed : [parsed]);
                            } catch {
                                resolve([]);
                            }
                        }
                    );
                });

                for (const vol of psOutput) {
                    if (vol?.DriveLetter) {
                        volumeMap[String(vol.DriveLetter).toUpperCase()] = vol;
                    }
                }
            } catch {
                // Ignore volume label fallback failure
            }
        }

        return fsList.map((item) => {
            const letter = (item.mount || item.fs || '').replace(/[/\\:]/g, '').toUpperCase();
            const vol = volumeMap[letter] || {};
            const total = Math.max(0, item.size || 0);
            const used = Math.max(0, item.used || 0);
            const free = Math.max(0, item.available ?? total - used);
            const calculatedUse = total > 0 ? (used / total) * 100 : 0;

            return {
                letter: letter ? `${letter}:` : item.mount,
                mount: item.mount || `${letter}:\\`,
                label: vol.FileSystemLabel || (letter === 'C' ? 'System' : 'Local Disk'),
                fsType: item.type || 'Unknown',
                totalBytes: total,
                usedBytes: used,
                freeBytes: free,
                usedPercentage: Math.min(100, Math.max(0, Number(item.use || calculatedUse.toFixed(1)))),
                ...describeVolume(vol, diskLayout)
            };
        });
    }

    /**
     * Categorize file extension into human readable category
     */
    private categorizeFile(ext: string): LargeFileInfo['category'] {
        const e = ext.toLowerCase();
        if (['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v'].includes(e)) return 'Video';
        if (['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz'].includes(e)) return 'Archive';
        if (['.iso', '.img', '.vmdk', '.vhd', '.vhdx', '.qcow2'].includes(e)) return 'Disk Image';
        if (['.exe', '.msi', '.dll', '.sys', '.bin'].includes(e)) return 'Executable';
        if (['.pdf', '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.csv', '.txt'].includes(e)) return 'Document';
        if (['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a'].includes(e)) return 'Audio';
        return 'Other';
    }

    /**
     * Scan drive or folder for top largest files and directory breakdown
     */
    async scanLargeFilesAndFolders(
        targetPath: string,
        maxDepth = 6,
        onProgress?: (progress: { filesScanned: number; currentDir: string }) => void
    ): Promise<LargeSpaceResult> {
        const resolvedPath = path.resolve(targetPath);
        if (!fs.existsSync(resolvedPath)) {
            throw new Error(`Target path does not exist: ${resolvedPath}`);
        }

        const topFiles: LargeFileInfo[] = [];
        const topFoldersMap = new Map<string, { size: number; count: number }>();
        let totalFilesScanned = 0;
        let totalBytesScanned = 0;
        let lastProgressTime = 0;

        const skipDirs = new Set([
            '$recycle.bin',
            'system volume information',
            'recovery',
            'winsxs',
            'msocache'
        ]);

        const walk = async (currentDir: string, depth: number, rootFolderKey?: string): Promise<number> => {
            if (depth > maxDepth) return 0;

            const now = Date.now();
            if (now - lastProgressTime > 250 && onProgress) {
                lastProgressTime = now;
                onProgress({ filesScanned: totalFilesScanned, currentDir });
            }

            let dirSizeBytes = 0;
            let entries: fs.Dirent[] = [];
            try {
                entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
            } catch {
                return 0; // Access denied or locked
            }

            for (const entry of entries) {
                const fullPath = path.join(currentDir, entry.name);

                try {
                    if (entry.isSymbolicLink()) {
                        continue;
                    }

                    if (entry.isDirectory()) {
                        if (skipDirs.has(entry.name.toLowerCase())) {
                            continue;
                        }

                        // Initialize top level folder entry before traversing children
                        if (depth === 0) {
                            topFoldersMap.set(fullPath, { size: 0, count: 0 });
                        }

                        // Determine top level folder key
                        const key = depth === 0 ? fullPath : (rootFolderKey || fullPath);
                        const subSize = await walk(fullPath, depth + 1, key);
                        dirSizeBytes += subSize;

                        if (depth === 0) {
                            const cur = topFoldersMap.get(fullPath);
                            if (cur) {
                                cur.size += subSize;
                            }
                        }
                    } else if (entry.isFile()) {
                        totalFilesScanned++;
                        try {
                            const stat = await fs.promises.stat(fullPath);
                            const fileSize = stat.size;
                            dirSizeBytes += fileSize;
                            totalBytesScanned += fileSize;

                            if (rootFolderKey) {
                                const cur = topFoldersMap.get(rootFolderKey);
                                if (cur) cur.count++;
                            }

                            // Once full, the last ranked file is the admission threshold.
                            if (topFiles.length < 50 || fileSize > topFiles[49].size) {
                                const ext = path.extname(entry.name);
                                topFiles.push({
                                    id: Buffer.from(fullPath).toString('base64'),
                                    path: fullPath,
                                    name: entry.name,
                                    size: fileSize,
                                    extension: ext,
                                    category: this.categorizeFile(ext),
                                    modifiedTime: stat.mtime.toISOString()
                                });

                                topFiles.sort((a, b) => b.size - a.size);
                                if (topFiles.length > 50) topFiles.pop();
                            }
                        } catch {
                            // File inaccessible
                        }
                    }
                } catch {
                    // Ignore transient entry errors
                }
            }

            return dirSizeBytes;
        };

        await walk(resolvedPath, 0);

        const topFolders: FolderSizeInfo[] = Array.from(topFoldersMap.entries())
            .map(([folderPath, info]) => ({
                path: folderPath,
                name: path.basename(folderPath) || folderPath,
                size: info.size,
                fileCount: info.count
            }))
            .sort((a, b) => b.size - a.size)
            .slice(0, 15);

        return {
            targetPath: resolvedPath,
            totalScannedFiles: totalFilesScanned,
            totalScannedBytes: totalBytesScanned,
            topFiles,
            topFolders
        };
    }

    /**
     * Retrieve list of installed applications and their storage footprint
     */
    async getInstalledApplications(): Promise<InstalledAppInfo[]> {
        if (process.platform !== 'win32') {
            return [];
        }

        const script = `
$paths = @(
    'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\Software\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
$apps = Get-ItemProperty $paths -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -and -not $_.SystemComponent -and -not $_.ParentKeyName } |
    Select-Object DisplayName, DisplayVersion, Publisher, InstallLocation, EstimatedSize, InstallDate

$appsList = @()
$seen = @{}
foreach ($a in $apps) {
    if ($seen[$a.DisplayName]) { continue }
    $seen[$a.DisplayName] = $true
    
    $sz = 0
    if ($a.EstimatedSize) {
        $sz = [int64]$a.EstimatedSize * 1024
    }
    $appsList += [PSCustomObject]@{
        name = $a.DisplayName
        version = $a.DisplayVersion
        publisher = $a.Publisher
        location = $a.InstallLocation
        size = $sz
        installDate = $a.InstallDate
    }
}
$appsList | ConvertTo-Json -Compress
`;

        return new Promise<InstalledAppInfo[]>((resolve) => {
            execFile(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', script],
                { maxBuffer: 15 * 1024 * 1024, timeout: 12000 },
                (err, stdout) => {
                    if (err || !stdout) {
                        resolve([]);
                        return;
                    }

                    try {
                        const parsed = JSON.parse(stdout);
                        const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed];

                        const results: InstalledAppInfo[] = list
                            .filter(hasAppName)
                            .map((item, index) => ({
                                id: `app_${index}_${Buffer.from(item.name).toString('base64').slice(0, 12)}`,
                                name: String(item.name).trim(),
                                version: item.version ? String(item.version).trim() : 'Unknown',
                                publisher: item.publisher ? String(item.publisher).trim() : 'Unknown Publisher',
                                location: item.location ? String(item.location).trim().replace(/^"|"$/g, '') : '',
                                size: Number(item.size || 0),
                                installDate: item.installDate ? String(item.installDate).trim() : ''
                            }))
                            .sort((a, b) => b.size - a.size);

                        resolve(results);
                    } catch {
                        resolve([]);
                    }
                }
            );
        });
    }

    /**
     * Safely reveal file or folder in Windows File Explorer
     */
    revealInExplorer(targetPath: string): boolean {
        if (!fs.existsSync(targetPath)) return false;
        shell.showItemInFolder(targetPath);
        return true;
    }

    /**
     * Open drive or folder in Windows File Explorer
     */
    async openPath(targetPath: string): Promise<void> {
        const message = await shell.openPath(targetPath);
        if (message) throw new Error(message);
    }

    /**
     * Safely delete a large file requested by the user, moving to Recycle Bin when possible
     */
    async deleteFile(filePath: string): Promise<{ success: boolean; bytesFreed: number }> {
        const resolved = path.resolve(filePath);
        if (!fs.existsSync(resolved)) {
            throw new Error('File does not exist.');
        }

        const stat = await fs.promises.stat(resolved);
        if (stat.isDirectory()) {
            throw new Error('Directories cannot be deleted via file cleaner.');
        }

        // Prevent deleting from protected Windows directories
        if (process.platform === 'win32') {
            const winDir = process.env.SystemRoot || 'C:\\Windows';
            const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
            const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
            if (isPathWithin(resolved, winDir) || isPathWithin(resolved, progFiles) || isPathWithin(resolved, progFilesX86)) {
                throw new Error('Protected system files cannot be deleted.');
            }
        }

        // Move to Recycle Bin via shell.trashItem for safety
        if (shell?.trashItem) {
            try {
                await shell.trashItem(resolved);
            } catch {
                await fs.promises.unlink(resolved);
            }
        } else {
            await fs.promises.unlink(resolved);
        }

        return { success: true, bytesFreed: stat.size };
    }
}
