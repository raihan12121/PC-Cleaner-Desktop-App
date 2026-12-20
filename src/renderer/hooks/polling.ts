// Only schedule the next refresh once the current request has settled.
export function createPoller(delay: number, load: (current: () => boolean) => Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let automatic = false;
    let busy = false;
    let queued = false;

    const refresh = async () => {
        clearTimeout(timer);
        if (busy) {
            queued = true;
            return;
        }
        busy = true;
        const token = generation;
        try {
            await load(() => token === generation);
        } catch (error) {
            console.error('Monitor refresh failed', error);
        } finally {
            busy = false;
            if (queued || automatic) timer = setTimeout(refresh, queued ? 0 : delay);
            queued = false;
        }
    };
    const stop = () => {
        generation++;
        automatic = false;
        queued = false;
        clearTimeout(timer);
    };
    const start = () => {
        if (automatic) return;
        automatic = true;
        timer = setTimeout(refresh, 0);
    };
    return { start, stop, refresh, invalidate: () => { generation++; } };
}
