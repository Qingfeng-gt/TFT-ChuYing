import { spawn } from 'node:child_process';
import { isRecord, MAX_MESSAGE_BYTES, SCHEMA_VERSION } from './protocol.mjs';

export class LocalWorker {
    #child;
    #pending = null;
    #failure = null;
    #nextId = 0;
    #label;

    #diagnostic = '';

    constructor(label, executable, args, { cwd, captureStderr = false } = {}) {
        this.#label = label;
        this.#child = spawn(executable, args, {
            cwd, stdio: ['pipe', 'pipe', captureStderr ? 'pipe' : 'inherit'], shell: false, windowsHide: true,
        });
        this.#child.stderr?.setEncoding('utf8');
        this.#child.stderr?.on('data', text => { this.#diagnostic = (this.#diagnostic + text).slice(-2048); });
        this.#child.on('error', error => this.close(error.message));
        this.#child.on('close', (code, signal) => {
            const detail = this.#diagnostic.trim();
            this.close(`进程已退出 (${signal ?? code})${detail ? `: ${detail}` : ''}`);
        });
        this.#child.stdin.on('error', error => this.close(error.message));
        this.#child.stdout.on('error', error => this.close(error.message));
        this.#child.stdout.on('data', chunk => this.#onData(chunk));
    }

    async request(method, params, timeoutMs, signal) {
        signal.throwIfAborted();
        if (this.#failure) throw this.#failure;
        if (this.#pending) throw new Error(`${this.#label}: 已有未完成请求`);
        const id = ++this.#nextId;
        const line = `${JSON.stringify({ version: SCHEMA_VERSION, id, method, params })}\n`;
        if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) throw new Error(`${this.#label}: 请求过大`);

        return new Promise((resolve, reject) => {
            const cancel = () => this.close('请求已取消');
            const timer = setTimeout(() => this.close(`${method} 请求超时 (${timeoutMs} ms)`), timeoutMs);
            this.#pending = {
                id, chunks: [], bytes: 0,
                finish: (error, value) => {
                    this.#pending = null;
                    clearTimeout(timer);
                    signal.removeEventListener('abort', cancel);
                    if (error) reject(error);
                    else resolve(value);
                },
            };
            signal.addEventListener('abort', cancel, { once: true });
            this.#child.stdin.write(line);
        });
    }

    close(reason = '会话已关闭') {
        if (this.#failure) return;
        this.#failure = new Error(`${this.#label}: ${reason}`);
        this.#pending?.finish(this.#failure);
        this.#child.stdin.destroy();
        this.#child.stdout.destroy();
        this.#child.stderr?.destroy();
        this.#child.kill();
    }

    #onData(chunk) {
        if (this.#failure) return;
        const pending = this.#pending;
        if (!pending) return this.close('收到无对应请求的输出');
        const newline = chunk.indexOf(10);
        if (newline !== -1 && newline !== chunk.length - 1) return this.close('同一请求只能回复一行');
        pending.bytes += chunk.length;
        if (pending.bytes > MAX_MESSAGE_BYTES) return this.close('响应过大');
        pending.chunks.push(chunk);
        if (newline === -1) return;

        try {
            const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pending.chunks, pending.bytes));
            const reply = JSON.parse(line);
            if (!isRecord(reply) || reply.version !== SCHEMA_VERSION || reply.id !== pending.id) {
                throw new Error('响应版本或请求 ID 不匹配');
            }
            if (Object.hasOwn(reply, 'error')) {
                if (typeof reply.error !== 'string' || Object.hasOwn(reply, 'result')) throw new Error('错误响应格式无效');
                return this.close(reply.error);
            }
            if (!Object.hasOwn(reply, 'result')) throw new Error('响应缺少 result');
            pending.finish(null, reply.result);
        } catch (error) {
            this.close(`无效响应: ${error.message}`);
        }
    }
}
