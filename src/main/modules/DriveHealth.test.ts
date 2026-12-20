import { describe, expect, it, vi } from 'vitest';
import si from 'systeminformation';
import { assessDrive, DriveHealth } from './DriveHealth';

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

    it.each([
        ['Predicted Failure', 'Failing', 20], ['Degraded', 'Watch', 60],
        ['Unknown', 'Unavailable', null], ['not supported', 'Unavailable', null],
        [undefined, 'Unavailable', null], [' Unexpected ', 'Unavailable', null]
    ])('classifies %s conservatively', (raw, healthStatus, healthScore) => {
        expect(assessDrive(raw)).toEqual({ healthStatus, healthScore });
    });

    it('handles missing temperatures without inventing a warning', () => {
        expect(assessDrive('Ok', null).healthStatus).toBe('Healthy');
        expect(assessDrive('Unknown', undefined).healthScore).toBeNull();
    });

    it('surfaces a failing secondary disk and never rates an empty scan', async () => {
        const disks = await si.diskLayout();
        const cleaner = new DriveHealth();
        vi.mocked(si.diskLayout).mockResolvedValueOnce([disks[0], { ...disks[1], smartStatus: 'Predicted Failure' }]);
        expect((await cleaner.scan()).priorityDrive?.metadata?.healthStatus).toBe('Failing');
        vi.mocked(si.diskLayout).mockResolvedValueOnce([disks[0], { ...disks[1], temperature: 30, smartStatus: 'Unknown' }]);
        expect((await cleaner.scan()).priorityDrive?.metadata?.healthScore).toBeNull();
        vi.mocked(si.diskLayout).mockResolvedValueOnce([]);
        expect((await cleaner.scan()).priorityDrive).toBeNull();
    });

    it('clean and rollback throw read-only errors', async () => {
        const driveHealth = new DriveHealth();
        await expect(driveHealth.clean()).rejects.toThrow('DriveHealth module is read-only operations.');
        await expect(driveHealth.rollback()).rejects.toThrow('Drive health is read-only and cannot be rolled back.');
    });
});
