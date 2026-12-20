import type { Args, RequestChannel, Result } from '../../main/ipc/contract';
import { useEffect, useMemo, useState } from 'react';

// Invalidate previous selections synchronously. Only the latest request may publish data.
export function createScan<T>(setData: (data: T | null) => void, setLoading: (loading: boolean) => void,
    setError: (error: string | null) => void) {
    let generation = 0;
    const clear = () => {
        generation++;
        setData(null);
        setLoading(false);
        setError(null);
    };
    const run = async (request: () => Promise<T>) => {
        clear();
        const id = generation;
        setLoading(true);
        try {
            const result = await request();
            if (id === generation) setData(result);
        } catch (err) {
            if (id === generation) setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (id === generation) setLoading(false);
        }
    };
    return { run, clear, cancel: () => { generation++; } };
}

export function useScan<K extends RequestChannel>(channel: K) {
    type T = Result<K>;
    const [data, setData] = useState<T | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const scan = useMemo(() => createScan<T>(setData, setLoading, setError), []);
    useEffect(() => scan.cancel, [scan]);
    const invoke = (...args: Args<K>) => scan.run(() => window.api.invoke(channel, ...args));
    return { invoke, loading, error, data, setData, clear: scan.clear };
}
