import { BaseModule, ScanItem, ScanResult, CleanResult } from './BaseModule';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import os from 'os';
import { logRestorePoint } from '../database/queries';

const execFileAsync = promisify(execFile);

// Only consider a missing installation on a ready local disk with a missing,
// unambiguously identified uninstaller beneath that installation.
async function orphanEvidence(location: unknown, command: unknown): Promise<string | null> {
    if (typeof location !== 'string' || typeof command !== 'string') return null;
    const dir = location.trim().replace(/^"([^"]+)"$/, '$1').replace(/[\\/]+$/, '');
    const match = /^(?:"([^"]+\.exe)"|([^\s"]+\.exe))(?:\s|$)/i.exec(command.trim());
    if (!match || !/^[A-Za-z]:\\.+/.test(dir)) return null;
    const exe = match[1] || match[2];
    if (!/^[A-Za-z]:\\/.test(exe) || /[%*?]/.test(dir + exe) ||
        path.win32.basename(exe).toLowerCase() === 'msiexec.exe') return null;
    const relative = path.win32.relative(dir, exe);
    if (!relative || relative.startsWith('..') || path.win32.isAbsolute(relative)) return null;
    try {
        const parent = path.dirname(dir);
        if (!(await fs.promises.stat(parent)).isDirectory()) return null;
        // An unavailable parent, denied access or an existing junction is inconclusive.
        await fs.promises.access(parent, fs.constants.R_OK);
    } catch { return null; }
    for (const file of [dir, exe]) {
        try {
            await fs.promises.lstat(file);
            return null;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
        }
    }
    return JSON.stringify([dir, command]);
}

export interface RegistryRestoreResult {
    total: number;
    restored: number;
    failures: { file: string; reason: string }[];
}

export class RegistryCleaner extends BaseModule<RegistryRestoreResult> {
    readonly moduleName = 'RegistryCleaner';

    private isWindows(): boolean {
        return os.platform() === 'win32';
    }

    async scan(): Promise<ScanResult> {
        if (!this.isWindows()) {
            return { items: [], totalBytes: 0 };
        }

        const items: ScanItem[] = [];

        // PowerShell script to enumerate HKLM, WOW6432Node, and HKCU Uninstall keys
        const psScript = `
      $paths = @(
          "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
          "HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
          "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
      )
      $orphans = @()

      foreach ($rootPath in $paths) {
          if (!(Test-Path -LiteralPath $rootPath)) { continue }
          $keys = Get-ChildItem -LiteralPath $rootPath -ErrorAction SilentlyContinue
          if (!$keys) { continue }

          foreach ($key in $keys) {
              try {
                  $props = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
                  if (!$props) { continue }

                  if ($props.WindowsInstaller -or $props.SystemComponent -or $props.ParentKeyName -or
                      $props.QuietUninstallString -or !$props.InstallLocation -or !$props.UninstallString) { continue }
                  $dir = [Environment]::ExpandEnvironmentVariables($props.InstallLocation).Trim().Trim('"')
                  if ($dir -notmatch '^[A-Za-z]:\\\\') { continue }
                  $drive = [System.IO.DriveInfo]::new($dir.Substring(0, 1))
                  if (!$drive.IsReady -or $drive.DriveType -ne 'Fixed') { continue }
                  $orphans += [PSCustomObject]@{
                      Path = $key.Name
                      DisplayName = $props.DisplayName
                      Location = $dir
                      Command = [Environment]::ExpandEnvironmentVariables($props.UninstallString)
                  }
              } catch {
                  # Ignore inaccessible registry keys
              }
          }
      }

      $orphans | ConvertTo-Json
    `;

        try {
            const { stdout } = await execFileAsync('powershell.exe', [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                psScript
            ]);

            if (stdout.trim()) {
                const parsed = JSON.parse(stdout);
                const orphans = Array.isArray(parsed) ? parsed : [parsed];

                let idCounter = 1;
                const seenPaths = new Set<string>();

                for (const orphan of orphans) {
                    if (!orphan || !orphan.Path) continue;
                    const evidence = await orphanEvidence(orphan.Location, orphan.Command);
                    if (!evidence) continue;
                    const normalizedPath = String(orphan.Path).trim();
                    if (seenPaths.has(normalizedPath.toLowerCase())) continue;
                    seenPaths.add(normalizedPath.toLowerCase());

                    items.push({
                        id: `reg_${idCounter++}`,
                        path: normalizedPath,
                        name: orphan.DisplayName || path.basename(normalizedPath),
                        size: 0,
                        category: 'Orphaned Installers',
                        selected: false,
                        metadata: { evidence }
                    });
                }
            }
        } catch (e) {
            throw new Error('Registry scan failed. ' + String(e));
        }

        return { items, totalBytes: 0 };
    }

    async clean(items: ScanItem[]): Promise<CleanResult> {
        if (!this.isWindows() || items.length === 0) {
            return { itemsRemoved: 0, bytesFreed: 0, success: true };
        }

        const current = new Map((await this.scan()).items.map(i => [i.path, i]));
        const removed: ScanItem[] = [];
        let skippedCount = 0;

        // 1. Create a dedicated session directory for this cleanup batch
        const timestamp = Date.now();
        const backupRoot = path.join(app.getPath('userData'), 'restore', 'registry');
        await fs.promises.mkdir(backupRoot, { recursive: true });
        const sessionDir = await fs.promises.mkdtemp(path.join(backupRoot, `session_${timestamp}_`));

        const validPathRegex = /^HKEY_(LOCAL_MACHINE|CURRENT_USER)\\Software\\(WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\Uninstall\\[^\\]+$/i;

        for (const item of items) {
            const candidate = current.get(item.path);
            if (!/^reg_[a-z0-9_]+$/i.test(item.id) || !validPathRegex.test(item.path) || !candidate || candidate.name !== item.name ||
                !item.metadata?.evidence || candidate.metadata?.evidence !== item.metadata.evidence) {
                console.warn(`Skipping invalid or changed registry candidate: ${item.path}`);
                skippedCount++;
                continue;
            }

            const itemBackup = path.join(sessionDir, `${item.id}.reg`);

            // Export registry key backup using reg.exe
            try {
                await execFileAsync('reg.exe', ['export', item.path, itemBackup, '/y']);
                const stat = await fs.promises.lstat(itemBackup);
                if (!stat.isFile() || !stat.size) throw new Error('Missing or empty registry export.');
            } catch (exportErr) {
                console.warn(`Registry backup failed for ${item.path}; skipping deletion for safety:`, exportErr);
                skippedCount++;
                continue;
            }

            // Delete the registry key using reg.exe delete only if backup succeeded
            try {
                await execFileAsync('reg.exe', ['delete', item.path, '/f']);
                removed.push(item);
            } catch (deleteErr) {
                console.warn(`Failed to delete registry key ${item.path} (may require elevation):`, deleteErr);
                skippedCount++;
            }
        }

        const itemsRemoved = removed.length;
        let warning: string | undefined;
        if (!itemsRemoved) {
            // Keep any failed exports for inspection but never treat them as a restore session.
            await fs.promises.rmdir(sessionDir).catch((): void => { /* Nonempty export folder. */ });
        }
        // Save session manifest and log restore point
        if (itemsRemoved > 0) {
            try {
                const manifestPath = path.join(sessionDir, 'manifest.json');
                await fs.promises.writeFile(manifestPath, JSON.stringify({
                    timestamp,
                    itemsCount: itemsRemoved,
                    items: removed.map(i => ({ id: i.id, path: i.path, name: i.name }))
                }, null, 2), 'utf8');

                logRestorePoint({ module: this.moduleName, filePath: sessionDir });
            } catch (e) {
                warning = `Could not register the backup in ${sessionDir}. ${String(e)}`;
            }
        }

        return {
            itemsRemoved,
            removedItemIds: removed.map(item => item.id),
            bytesFreed: 0,
            skippedCount,
            success: itemsRemoved > 0 || items.length === 0,
            error: warning ?? (skippedCount > 0 ? `${skippedCount} registry key(s) could not be removed (changed entries or insufficient permissions).` : undefined)
        };
    }

    async rollback(): Promise<RegistryRestoreResult> {
        if (!this.isWindows()) throw new Error('Registry restore requires Windows.');
        const backupRoot = path.join(app.getPath('userData'), 'restore', 'registry');
        if (!fs.existsSync(backupRoot)) {
            throw new Error('No registry backups found to restore.');
        }

        const entries = await fs.promises.readdir(backupRoot, { withFileTypes: true });
        const sessions = entries.filter(e => e.isDirectory() && /^session_\d+(?:_\w+)?$/.test(e.name))
            .map(e => e.name)
            .sort((a, b) => Number(b.split('_')[1]) - Number(a.split('_')[1]));

        for (const session of sessions) {
            const dir = path.join(backupRoot, session);
            const files = await this.sessionFiles(dir, /^session_\d+$/.test(session));
            if (files.length) return this.importFiles(dir, files);
        }

        // Fallback for older flat backups
        const legacyFiles = entries.filter(e => e.isFile() && e.name.endsWith('.reg')).map(e => e.name).sort().reverse();
        if (legacyFiles.length === 0) {
            throw new Error('No registry backups found to restore.');
        }

        return this.importFiles(backupRoot, [legacyFiles[0]]);
    }

    private async sessionFiles(dir: string, legacy: boolean): Promise<string[]> {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        const files = entries.filter(e => e.isFile() && /^reg_[a-z0-9_]+\.reg$/i.test(e.name)).map(e => e.name);
        if (!files.length) return [];
        const manifest = entries.find(e => e.name === 'manifest.json');
        let selected = files;
        if (manifest) {
            if (!manifest.isFile()) return [];
            const data = await fs.promises.readFile(path.join(dir, manifest.name), 'utf8');
            try {
                const parsed = JSON.parse(data);
                if (!Array.isArray(parsed?.items) || parsed.itemsCount !== parsed.items.length) return [];
                selected = parsed.items.map((item: { id: string }) => item.id + '.reg');
                if (new Set(selected).size !== selected.length || selected.some(file => !files.includes(file))) return [];
            } catch { return []; }
        } else if (!legacy) {
            return [];
        }
        for (const file of selected) {
            if (!(await fs.promises.lstat(path.join(dir, file))).size) return [];
        }
        return selected;
    }

    private async importFiles(directory: string, files: string[]): Promise<RegistryRestoreResult> {
        const failures: RegistryRestoreResult['failures'] = [];
        for (const file of files) {
            try {
                await execFileAsync('reg.exe', ['import', path.join(directory, file)]);
            } catch (err) {
                failures.push({ file, reason: String(err) });
            }
        }
        const restored = files.length - failures.length;
        if (!restored) {
            throw new Error(`No registry files restored (0 of ${files.length}). ` +
                failures.map(f => f.file + ' - ' + f.reason).join('\n'));
        }
        return { total: files.length, restored, failures };
    }
}
