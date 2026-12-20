import { expect, it, vi } from 'vitest';
import { createScan } from './useScan';

it('invalidates old duplicate selections immediately and leaves them cleared on failure', async () => {
    const data = vi.fn();
    const error = vi.fn();
    const scan = createScan<string>(data, vi.fn(), error);
    await scan.run(async () => 'old folder');
    const failed = scan.run(async () => { throw new Error('unavailable'); });
    expect(data).toHaveBeenLastCalledWith(null);
    await failed;
    expect(data).toHaveBeenLastCalledWith(null);
    expect(error).toHaveBeenLastCalledWith('unavailable');
});

it('clears analyzer results on drive change even when the old drive finishes later', async () => {
    const data = vi.fn();
    const loading = vi.fn();
    const scan = createScan<string>(data, loading, vi.fn());
    let finish!: (drive: string) => void;
    const first = scan.run(() => new Promise(resolve => { finish = resolve; }));
    scan.clear();
    finish('C:');
    await first;
    expect(data).toHaveBeenLastCalledWith(null);
    expect(loading).toHaveBeenLastCalledWith(false);
    await scan.run(async () => 'D:');
    expect(data).toHaveBeenLastCalledWith('D:');
});

it('ignores duplicate results arriving after a newer selection', async () => {
    const data = vi.fn();
    const scan = createScan<string>(data, vi.fn(), vi.fn());
    let finish!: (folder: string) => void;
    const first = scan.run(() => new Promise(resolve => { finish = resolve; }));
    await scan.run(async () => 'new');
    finish('old');
    await first;
    expect(data).toHaveBeenLastCalledWith('new');
});
