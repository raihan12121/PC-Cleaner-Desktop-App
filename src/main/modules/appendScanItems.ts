// A large subtree can exceed V8's function argument limit with push(...items).
export function appendScanItems<T>(target: T[], items: readonly T[]): void {
    for (const item of items) target.push(item);
}
