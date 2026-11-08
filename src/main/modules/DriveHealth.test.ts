import { describe, expect, it, vi } from 'vitest';
import { DriveHealth } from './DriveHealth';

vi.mock('systeminformation', () => ({
    default: {
        diskLayout: vi.fn().mockResolvedValue([
            {
                device: 'C:',
                name: 'Samsung SSD 980',
                vendor: 'Samsung',
                size: 512 * 1024 * 1024 * 1024,
                type: 'NVMe',
                interfaceType: 'PCIe',
                smartStatus: 'Ok',
                temperature: 42
            },
            {
                device: 'D:',
                name: 'Seagate Barracuda',
                vendor: 'Seagate',
                size: 1024 * 1024 * 1024 * 1024,
                type: 'HDD',
                interfaceType: 'SATA',
                smartStatus: 'Warning',
                temperature: 65
            }
        ])
    }
}));

describe('DriveHealth Module', () => {
    it('scans and returns disk health metrics and S.M.A.R.T. statuses', async () => {
        const driveHealth = new DriveHealth();
        const result = await driveHealth.scan();

        expect(result.items.length).toBe(2);

        // First drive (healthy)
        const primary = result.items[0];
        expect(primary.name).toContain('Samsung');
        expect(primary.metadata?.healthScore).toBe(100);
        expect(primary.metadata?.healthStatus).toBe('Healthy');
        expect(primary.metadata?.temperature).toBe('42°C');

        // Second drive (warning)
        const secondary = result.items[1];
        expect(secondary.metadata?.healthScore).toBe(60);
        expect(secondary.metadata?.healthStatus).toBe('Watch');
    });

    it('clean and rollback throw read-only errors', async () => {
        const driveHealth = new DriveHealth();
        await expect(driveHealth.clean()).rejects.toThrow('DriveHealth module is read-only operations.');
        await expect(driveHealth.rollback()).rejects.toThrow('Drive health is read-only and cannot be rolled back.');
    });
});
