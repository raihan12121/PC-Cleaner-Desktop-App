import { describe, expect, it, beforeEach, vi } from 'vitest';
import si from 'systeminformation';
import { ProcessManager } from './ProcessManager';

describe('ProcessManager Module', () => {
    let processManager: ProcessManager;

    beforeEach(() => {
        processManager = new ProcessManager();
    });

    it('retrieves running processes with memory and cpu stats', async () => {
        const processes = await processManager.getProcesses();
        expect(Array.isArray(processes)).toBe(true);
        expect(processes.length).toBeGreaterThan(0);

        const first = processes[0];
        expect(first.pid).toBeGreaterThan(0);
        expect(typeof first.name).toBe('string');
        expect(typeof first.memMb).toBe('number');
        expect(typeof first.cpu).toBe('number');
    }, 15000);

    it.each(['csrss.exe', 'WINLOGON.EXE', 'lsass.exe', 'svchost.exe'])('protects %s regardless of PID', async name => {
        await expect(processManager.killProcess(999999, 'start', name)).rejects.toThrow('Protected');
    });

    it('rejects missing or changed identities before issuing any termination command', async () => {
        const pid = 999999;
        const processes = vi.spyOn(si, 'processes').mockResolvedValue({
            list: [{ pid, started: 'later', name: 'sample.exe', user: 'local' }]
        } as si.Systeminformation.ProcessesData);
        try {
            await expect(processManager.killProcess(pid)).rejects.toThrow('unidentified');
            await expect(processManager.killProcess(pid, 'earlier', 'sample.exe')).rejects.toThrow('changed');
            await expect(processManager.killProcess(pid, 'later', 'different.exe')).rejects.toThrow('changed');
            await expect(processManager.killProcess(pid + 1, 'later', 'sample.exe')).rejects.toThrow('exited');
        } finally {
            processes.mockRestore();
        }
    });

    it('rejects terminating invalid or protected system PIDs', async () => {
        await expect(processManager.killProcess(0)).rejects.toThrow('Cannot terminate critical system process.');
        await expect(processManager.killProcess(4)).rejects.toThrow('Cannot terminate critical system process.');
        await expect(processManager.killProcess(process.pid)).rejects.toThrow('Cannot terminate the current application process.');
    });
});
