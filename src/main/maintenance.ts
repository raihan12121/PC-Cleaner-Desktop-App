// Share one queue across IPC handlers and scheduled jobs. Keep validation,
// filesystem changes and history writes together, even across await points.
let tail = Promise.resolve();

export function runMaintenance<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = tail.then(operation);
    // A failed operation still rejects for its caller, but releases the queue.
    const release = (): void => undefined;
    tail = result.then(release, release);
    return result;
}
