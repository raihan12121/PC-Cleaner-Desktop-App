import { BaseModule, ScanItem, ScanResult, CleanResult } from './BaseModule';
import { execFile } from 'child_process';
import { promisify } from 'util';
import si from 'systeminformation';
import os from 'os';

const execFileAsync = promisify(execFile);

export class RamOptimizer extends BaseModule {
    readonly moduleName = 'RamOptimizer';

    async scan(): Promise<ScanResult> {
        const mem = await si.mem();
        const inUse = mem.used ?? mem.active ?? 0;
        const items: ScanItem[] = [];

        // Abstract item representing the RAM pressure
        items.push({
            id: 'ram_usage',
            name: 'System Memory',
            path: 'RAM',
            size: inUse, // bytes in use
            category: 'Memory',
            selected: true,
            metadata: { total: mem.total }
        });

        return { items, totalBytes: inUse };
    }

    async clean(): Promise<CleanResult> {
        if (os.platform() !== 'win32') {
            return { itemsRemoved: 0, bytesFreed: 0, success: false, error: 'RAM optimization is only supported on Windows.' };
        }
        try {
            const before = await si.mem();
            const fullScript = `
          $ErrorActionPreference = 'Stop'
          if (-not ([System.Management.Automation.PSTypeName]'psapi').Type) {
              Add-Type -TypeDefinition '
              using System;
              using System.Runtime.InteropServices;
              public class psapi {
                  [DllImport("psapi.dll")]
                  public static extern int EmptyWorkingSet(IntPtr hwProc);
              }'
          }
          $succeeded = 0
          $failed = 0
          Get-Process | Where-Object { $_.Id -ne $PID } | ForEach-Object {
              try {
                  if ([psapi]::EmptyWorkingSet($_.Handle) -ne 0) { $succeeded++ }
                  else { $failed++ }
              } catch { $failed++ }
          }
          [PSCustomObject]@{ succeeded = $succeeded; failed = $failed } | ConvertTo-Json -Compress
        `;
            const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', fullScript]);
            const { succeeded, failed } = JSON.parse(stdout);
            if (![succeeded, failed].every(value => Number.isSafeInteger(value) && value >= 0)) {
                throw new Error('Invalid memory optimization result.');
            }
            if (!succeeded) {
                return {
                    success: false, itemsRemoved: 0, skippedCount: failed, bytesFreed: 0,
                    error: failed ? `No working sets trimmed. ${failed} attempts failed.` : 'No eligible processes found.'
                };
            }

            // System-wide usage may change independently of the working set calls.
            const after = await si.mem().catch((): null => null);
            const delta = after ? (before.used ?? before.active) - (after.used ?? after.active) : 0;
            return {
                success: true, itemsRemoved: succeeded, skippedCount: failed,
                bytesFreed: Number.isFinite(delta) ? Math.max(0, delta) : 0
            };
        } catch (e) {
            return { itemsRemoved: 0, bytesFreed: 0, success: false, error: String(e) };
        }
    }

    async rollback(): Promise<void> {
        throw new Error('RAM optimization cannot be rolled back.');
    }
}
