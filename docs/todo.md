# 待办

> 所有者提的、还没排期的问题和改进。动手前先看这里；做完一条就删掉，并在 `CHANGELOG.md` 记一行。每条写现象、查到的原因、动手时要注意的；细节多的写在对应规格或分册，这里只放链接。改界面的照例先出设计稿。

## 问题

暂无。

## 改进

### 面向用户的 README 和同步服务一键部署（2026-12-09 所有者定：等剩下的功能做完一起做）

- 2026-11-05 写到一半的草稿在 worktree `.claude/worktrees/readme-users`（分支 `worktree-readme-users`，基于 2026-10-28 的主线，全部未提交）。草稿内容：`README.md` 改写成给用户看的介绍（功能、下载安装、首次打开怎么放行、快速上手）；同步服务加「Deploy to Cloudflare」一键部署（`services/sync/package.json` 的 `predeploy` 和 `cloudflare.bindings` 里两项机密的填写说明、新文件 `services/sync/.dev.vars.example`，`docs/handbook/sync-service.md` 补说明）。
- 动手时以当时的主线为准重写，草稿只作参考：功能列表照 `CHANGELOG.md` 补全；先查 GitHub 上有没有发布过 Release，没有就不能写「下载安装」；README 是对外公开的，写法由所有者定。做完后那个 worktree 可以删。

### 标签小窗、拖动第一版没做的（2026-12-16）

规格见 [tab-windows.md](specs/tab-windows.md)，并排见 [split-view.md](specs/split-view.md)。每条都要先出设计稿。

- **标签栏内拖动排序**：现在按住标签在标签栏里左右拖，松手什么也不做（`core/tab-drag.ts` 只认拖出）。做的时候和拖出共用一套手势，并排的一对整对当一个单位移动；小窗拖回时插入位置的算法（`tabDropLayout`）可以复用。
- **跨窗口粘贴**：在主窗口的文件区「复制」，到小窗里另一台服务器的文件区「粘贴」，现在不行，跨窗口只能拖。剪贴板（`core/file-clipboard.ts`）每个窗口一份，记着的是本窗口的文件区；要做得经 Rust 在窗口之间转交「复制了什么」，照跨窗口拖文件的做法（`apps/desktop/src-tauri/src/file_drag.rs`，内容只经 invoke 交给取的那个窗口）。
- **跨服务器移动**：两台服务器之间现在只复制、不移动（所有者 2026-12-10 定的第一版范围）。要做的话是复制成功后再删源，删源前要确认，复制一半失败时源不能动。
- **传文件时搬窗口**：会话的文件区有传输没完成时不能移到别的窗口（提示「文件传输完成后才能移动该会话」）。传输进度的 Channel 在发起的窗口里，要搬就得把进行中的传输一起交过去。
- **拖到某一块终端上直接并排**：把小窗拖回主窗口时，现在只能插进标签栏；拖到终端区域的左半、右半直接和那个标签并排，第一版没做（[split-view.md](specs/split-view.md) 里「以后做拖动标签时」）。

### 机密不经过前端（2026-12-16 所有者批准方案，开放给别人用之前做）

- 规格：[secrets-backend.md](specs/secrets-backend.md)，分四步，两个拍板点都已定。
- 会改三个平台的连接主路径，动手时别和其他改连接的工作同时进行。
