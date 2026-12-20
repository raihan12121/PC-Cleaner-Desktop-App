import type { Args, RequestChannel, Result } from '../../main/ipc/contract';
import { useState, useCallback } from 'react';

/**
 * A handy hook to manage IPC call states (loading, error, data).
 */
export function useIpc<K extends RequestChannel>(channel: K) {
    type T = Result<K>;
    const [data, setData] = useState<T | null>(null);
    const [loading, setLoading] = useState<boolean>(false);
    const [error, setError] = useState<string | null>(null);

    const invoke = useCallback(async (...args: Args<K>) => {
        setLoading(true);
        setError(null);
        try {
            const result = await window.api.invoke(channel, ...args);
            setData(result);
            return result;
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            throw err;
        } finally {
            setLoading(false);
        }
    }, [channel]);

    return { invoke, data, loading, error, setData };
}
