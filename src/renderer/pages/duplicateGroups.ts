import type { ScanResult } from '../../main/modules/BaseModule';

export function groupDuplicates(scan: ScanResult | null) {
    const groups = new Map<string, ScanResult['items']>();
    for (const item of scan?.items ?? []) {
        const group = groups.get(item.category) ?? [];
        group.push(item);
        groups.set(item.category, group);
    }
    return Array.from(groups, ([groupName, items]) => ({ groupName, items }));
}
