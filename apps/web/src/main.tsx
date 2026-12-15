import {
  App,
  createMockBackend,
  guardStrayFileDrops,
  SessionWindowApp,
  type MenuItem,
  type OpenSessionOptions,
  type SessionWindowHost,
  type SshBackend,
} from '@evershell/ui';
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RelaySettingsDialog, loadRelay } from './relay-bar';
import { createWasmBackend, type RelayConfig } from './wasm-backend';
import './web.css';

// URL 带 ?mock 时用假后端，不连服务器也能完整预览界面
const params = new URLSearchParams(location.search);
const useMock = params.has('mock');

let relay = loadRelay();
const backend: SshBackend = useMock ? createMockBackend() : createWasmBackend(() => relay);

function WebApp() {
  const [relayOpen, setRelayOpen] = useState(false);
  const menuExtras: MenuItem[] = useMock
    ? [{ type: 'label', label: '当前使用 Mock 后端（?mock）' }]
    : [{ label: '中转设置…', onSelect: () => setRelayOpen(true) }];

  return (
    <>
      <App backend={backend} menuExtras={menuExtras} />
      {relayOpen && (
        <RelaySettingsDialog
          initial={relay}
          onSave={(next: RelayConfig) => {
            relay = next;
          }}
          onClose={() => setRelayOpen(false)}
        />
      )}
    </>
  );
}

// 预览桌面端的小窗（只放一个会话的独立窗口）：?mock&view=session-window，加 &kind=rdp 看远程桌面，
// 加 &kind=legacy 看用了旧加密算法的会话（状态栏的「旧算法」标签）。
// 网页版自己没有小窗；这里没有主窗口，「放回主窗口」、编辑文件不起作用
const previewSession: OpenSessionOptions | null =
  useMock && params.get('view') === 'session-window'
    ? params.get('kind') === 'rdp'
      ? // 假后端预置的远程桌面（packages/ui/src/mock/mock-rdp.ts）
        { serverId: 'mock-rdp-win-test', name: 'win-test', host: '10.1.0.50', port: 3389, user: 'Administrator', auth: { type: 'password', password: 'mock' }, proto: 'rdp' }
      : params.get('kind') === 'legacy'
        ? // 假后端预置的「老交换机」（packages/ui/src/mock/mock-legacy.ts），这个标签已「仅本次允许」旧加密算法
          { serverId: 'mock-ssh-legacy-switch', name: '老交换机', host: '192.168.1.1', port: 22, user: 'admin', auth: { type: 'password', password: 'mock' }, legacyAlgorithms: true }
        : { serverId: null, name: 'web-01', host: '10.0.0.11', port: 22, user: 'root', auth: { type: 'password', password: 'mock' } }
    : null;

/** 小窗的平台那一头：预览里什么都不做，标题写到网页标题上 */
const previewHost: SessionWindowHost = {
  take: async () => null,
  onPack: () => () => {},
  putBack: async () => false,
  onDrop: () => () => {},
  onCloseRequested: () => () => {},
  close: () => {},
  setTitle: (title) => {
    document.title = title;
  },
  post: () => {},
  listen: () => () => {},
};

// 文件拖到没人接的地方时不让浏览器把页面换成那个文件
guardStrayFileDrops();

createRoot(document.getElementById('root')!).render(
  <StrictMode>{previewSession ? <SessionWindowApp backend={backend} host={previewHost} preview={previewSession} /> : <WebApp />}</StrictMode>,
);
