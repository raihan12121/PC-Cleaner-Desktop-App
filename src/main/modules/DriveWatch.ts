import { ScanResult } from './BaseModule';

const INTERVAL = 5 * 60 * 1000;

export class DriveWatch {
    private timer?: ReturnType<typeof setTimeout>;
    private generation = 0;
    private enabled = false;
    private readonly previous = new Map<string, string>();

    constructor(
        private readonly scan: () => Promise<ScanResult>,
        private readonly notify: (name: string, status: string) => void
    ) {}

    setEnabled(enabled: boolean): void {
        if (this.enabled === enabled) return;
        this.enabled = enabled;
        this.generation++;
        clearTimeout(this.timer);
        if (enabled) void this.check(this.generation);
        else this.previous.clear();
    }

    private async check(generation: number): Promise<void> {
        try {
            const { items } = await this.scan();
            if (generation !== this.generation) return;
            for (const item of items) {
                const key = JSON.stringify([item.path, item.name]);
                const status = item.metadata?.healthStatus;
                if (status === 'Healthy') {
                    this.previous.delete(key);
                    continue;
                }
                if (status !== 'Watch' && status !== 'Failing') continue;
                const last = this.previous.get(key);
                if (!last || (last === 'Watch' && status === 'Failing')) {
                    this.notify(item.name, status);
                }
                this.previous.set(key, status);
            }
        } catch (error) {
            console.warn('Drive watch check failed', error);
        } finally {
            if (generation === this.generation) {
                this.timer = setTimeout(() => void this.check(generation), INTERVAL);
            }
        }
    }
}
