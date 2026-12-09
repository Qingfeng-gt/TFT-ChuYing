import { safeStorage } from 'electron';
import Store from 'electron-store';
import { readCloudSettings } from './cloud-brain';
import { DEEPSEEK_DEFAULTS, type CloudProfile, type CloudSettings } from './cloud-types';

/**
 * 云端大脑凭据存储
 * @description API Key 用系统密钥存储加密，不落明文。AI 接管和 S19 测试共用同一份配置。
 */
export class CloudCredentials {
    private readonly store = new Store<{profile: CloudSettings & {encryptedKey?: string}}>({
        name: 's19-cloud', defaults: {profile: {...DEEPSEEK_DEFAULTS}},
    });

    public profile(): CloudProfile {
        const stored = this.store.get('profile');
        const storageAvailable = this.canEncrypt();
        return {...readCloudSettings(stored), hasKey: storageAvailable && Boolean(stored.encryptedKey), storageAvailable};
    }

    public save(raw: unknown): CloudProfile {
        const settings = readCloudSettings(raw);
        const old = this.store.get('profile');
        const value = (raw as {apiKey?: unknown}).apiKey;
        if (value !== undefined && typeof value !== 'string') throw new Error('API Key 格式无效');
        const key = value?.trim();
        if (key) {
            if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new Error('API Key 格式无效');
            if (!this.canEncrypt()) throw new Error('系统密钥存储不可用，不会明文保存 API Key');
            this.store.set('profile', {...settings, encryptedKey: safeStorage.encryptString(key).toString('base64')});
        } else {
            if (old.encryptedKey && (old.baseUrl !== settings.baseUrl || old.platform !== settings.platform)) {
                throw new Error('更换平台或 Base URL 时请填写新 API Key，或先清除原密钥');
            }
            this.store.set('profile', {...settings, ...(old.encryptedKey ? {encryptedKey: old.encryptedKey} : {})});
        }
        return this.profile();
    }

    public clear(): CloudProfile {
        this.store.set('profile', readCloudSettings(this.store.get('profile')));
        return this.profile();
    }

    public read(): {settings: CloudSettings; apiKey: string} {
        const stored = this.store.get('profile');
        const settings = readCloudSettings(stored);
        if (!stored.encryptedKey || !this.canEncrypt()) throw new Error('请先在「设置 → 云端大脑」保存 API Key');
        try {
            const apiKey = safeStorage.decryptString(Buffer.from(stored.encryptedKey, 'base64'));
            if (!/^[\x21-\x7e]{8,512}$/.test(apiKey)) throw new Error('invalid key');
            return {settings, apiKey};
        } catch {
            throw new Error('无法解密 API Key，请重新填写并保存');
        }
    }

    private canEncrypt(): boolean {
        return safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
    }
}

/** 共享单例：主进程的 AI IPC 和 AI 接管都读写同一份配置 */
export const cloudCredentials = new CloudCredentials();
