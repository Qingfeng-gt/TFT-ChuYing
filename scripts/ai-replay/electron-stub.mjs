/** 离线状态模型测试用的 electron 桩，只覆盖 Logger 需要的最小接口。 */
export const app = {
    getPath: () => process.cwd(),
    getVersion: () => 'offline-test',
};

export class BrowserWindow {}

export default {app, BrowserWindow};
