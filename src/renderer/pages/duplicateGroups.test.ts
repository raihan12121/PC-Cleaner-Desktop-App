import { expect, it } from 'vitest';
import { groupDuplicates } from './duplicateGroups';

it('handles the initial null scan and a cleared or empty result', () => {
    expect(groupDuplicates(null)).toEqual([]);
    expect(groupDuplicates({ items: [], totalBytes: 0 })).toEqual([]);
});

it('groups duplicate selections without losing the retained copy', () => {
    const item = { id: 'a', name: 'a', path: 'a', category: 'pair', size: 1, selected: false };
    const items = [item, { ...item, id: 'b', selected: true }];
    expect(groupDuplicates({ items, totalBytes: 1 })).toEqual([{ groupName: 'pair', items }]);
});
