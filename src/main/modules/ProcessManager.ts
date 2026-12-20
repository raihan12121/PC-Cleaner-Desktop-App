import { exec, execFile } from 'child_process';
import si from 'systeminformation';

const protectedNames = new Set([
    'system', 'registry', 'smss', 'csrss', 'wininit', 'services', 'lsass', 'lsaiso', 'winlogon',
    'svchost', 'dwm', 'fontdrvhost', 'secure system', 'memory compression', 'sihost', 'explorer',
    'taskhostw', 'logonui', 'msmpeng', 'securityhealthservice', 'systemd', 'launchd', 'init'
]);

function isProtected(pid: number, name: string, user?: string) {
    return pid <= 4 || pid === process.pid || !name ||
        protectedNames.has(name.toLowerCase().replace(/\.exe$/, '')) ||
        /(?:^|\\)(system|local service|network service|root)$/i.test(user ?? '');
}

export interface ProcessDetails {
    started: string;
    canTerminate: boolean;
    pid: number;
    name: string;
    windowTitle?: string;
    cpu: number;
    memRss: number; // in KB
    memMb: number;  // in MB
    user?: string;
    path?: string;
    isApp: boolean;
    status: string;
}

export class ProcessManager {
    /**
     * Retrieve all running processes, tagging interactive desktop applications
     */
    async getProcesses(): Promise<ProcessDetails[]> {
        const [siProcesses, windowTitlesMap] = await Promise.all([
            si.processes().catch((): si.Systeminformation.ProcessesData => ({ all: 0, running: 0, blocked: 0, sleeping: 0, unknown: 0, list: [] })),
            this.getWindowsTasklist()
        ]);

        const results: ProcessDetails[] = [];

        for (const proc of siProcesses.list) {
            // Ignore System Idle Process (PID 0) and invalid PIDs
            if (proc.pid <= 0) continue;

            const winInfo = windowTitlesMap.get(proc.pid);
            const hasWindow = Boolean(winInfo?.windowTitle && winInfo.windowTitle !== 'N/A' && winInfo.windowTitle.trim().length > 0);
            
            // Interactive apps: has window title or is running under interactive user session
            const isUserApp = hasWindow || (
                proc.user && 
                !proc.user.includes('SYSTEM') && 
                !proc.user.includes('LOCAL SERVICE') && 
                !proc.user.includes('NETWORK SERVICE') &&
                !proc.name.toLowerCase().startsWith('svchost')
            );

            const memKb = Math.max(0, proc.memRss || 0);
            const memMb = Number((memKb / 1024).toFixed(1));

            results.push({
                pid: proc.pid,
                started: proc.started,
                canTerminate: !!proc.started && !isProtected(proc.pid, proc.name, winInfo?.user || proc.user),
                name: proc.name,
                windowTitle: winInfo?.windowTitle && winInfo.windowTitle !== 'N/A' ? winInfo.windowTitle : undefined,
                cpu: Number(Math.max(0, proc.cpu || 0).toFixed(1)),
                memRss: memKb,
                memMb,
                user: winInfo?.user || proc.user || undefined,
                path: proc.path || undefined,
                isApp: Boolean(isUserApp),
                status: winInfo?.status || proc.state || 'running'
            });
        }

        // Sort by memory usage descending by default
        return results.sort((a, b) => b.memMb - a.memMb);
    }

    /**
     * Parse tasklist /V /FO CSV on Windows to correlate window titles and users
     */
    private async getWindowsTasklist(): Promise<Map<number, { windowTitle?: string; user?: string; status?: string }>> {
        const map = new Map<number, { windowTitle?: string; user?: string; status?: string }>();
        if (process.platform !== 'win32') {
            return map;
        }

        return new Promise((resolve) => {
            exec('tasklist /V /FO CSV', { maxBuffer: 10 * 1024 * 1024, timeout: 4000 }, (err, stdout) => {
                if (err || !stdout) {
                    resolve(map);
                    return;
                }

                try {
                    const lines = stdout.split(/\r?\n/);
                    // Skip header
                    for (let i = 1; i < lines.length; i++) {
                        const line = lines[i].trim();
                        if (!line) continue;

                        // Basic CSV parser for quoted fields
                        const parts = line.match(/(?:^|,)("(?:[^"]|"")*"|[^,]*)/g);
                        if (parts && parts.length >= 9) {
                            const clean = parts.map(p => p.replace(/^,?"?|"$/g, '').replace(/""/g, '"').trim());
                            const pid = parseInt(clean[1], 10);
                            if (!isNaN(pid)) {
                                map.set(pid, {
                                    status: clean[5],
                                    user: clean[6],
                                    windowTitle: clean[8]
                                });
                            }
                        }
                    }
                } catch {
                    // Ignore CSV parsing error
                }

                resolve(map);
            });
        });
    }

    /**
     * Terminate / End task a specific process by PID
     */
    async killProcess(pid: number, started?: string, name?: string): Promise<{ success: boolean }> {
        if (!Number.isSafeInteger(pid) || pid <= 4) throw new Error('Cannot terminate critical system process.');
        if (pid === process.pid) throw new Error('Cannot terminate the current application process.');
        if (!started || !name || isProtected(pid, name)) throw new Error('Protected or unidentified process.');

        const live = (await si.processes()).list.find(proc => proc.pid === pid);
        if (!live || live.started !== started || live.name !== name || isProtected(pid, live.name, live.user)) {
            throw new Error('Process exited, changed or is protected. Refresh the list.');
        }

        if (process.platform === 'win32') {
            // Hold the process handle during the final identity check. Never retry with a bare PID.
            const script = `
                $ErrorActionPreference = 'Stop'
                $target = Get-Process -Id ${pid}
                try {
                    $null = $target.Handle
                    if ($target.SessionId -eq 0 -or $target.SessionId -ne (Get-Process -Id $PID).SessionId -or
                        $target.StartTime.ToString('yyyy-MM-dd HH:mm:ss') -ne $env:PC_EXPECTED_START -or
                        ($target.ProcessName + '.exe') -ne $env:PC_EXPECTED_NAME) {
                        throw 'Process identity or session changed.'
                    }
                    $target.Kill()
                    if (!$target.WaitForExit(3000)) { throw 'Process did not exit.' }
                } finally { $target.Dispose() }
            `;
            await new Promise<void>((resolve, reject) => {
                execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
                    timeout: 8000,
                    env: { ...process.env, PC_EXPECTED_START: started, PC_EXPECTED_NAME: name }
                }, err => err ? reject(err) : resolve());
            });
        } else {
            process.kill(pid, 'SIGTERM');
        }
        return { success: true };
    }
}
