import { it, expect } from 'vitest';
import { appendScanItems } from './appendScanItems';

it('preserves order across empty and oversized directory batches', () => {
    const paths = ['first'];
    const subtree = Array.from({ length: 250_000 }, (_, i) => 'file-' + i);
    appendScanItems(paths, subtree);
    appendScanItems(paths, []);
    appendScanItems(paths, ['last']);
    expect(paths).toHaveLength(250_002);
    expect(paths[0]).toBe('first');
    expect(paths[250_000]).toBe('file-249999');
    expect(paths.at(-1)).toBe('last');
});
