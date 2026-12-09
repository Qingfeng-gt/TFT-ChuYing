export class LocalWorker {
    constructor(label: string, executable: string, args: string[], options?: { cwd?: string; captureStderr?: boolean });
    request(method: string, params: unknown, timeoutMs: number, signal: AbortSignal): Promise<unknown>;
    close(reason?: string): void;
}
