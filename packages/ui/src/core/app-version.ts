// 应用版本号，由桌面端、网页端的 vite.config.ts 从 tauri.conf.json 读出来注入（docs/handbook/release.md#版本号）。
// 声明放在这个模块里而不是 .d.ts：两端的类型检查只看得到被 import 的文件。单元测试里没有注入，为 null
declare const __APP_VERSION__: string | undefined;

export const APP_VERSION: string | null = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : null;
