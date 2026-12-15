# 待办

> 所有者提的、还没排期的问题和改进。动手前先看这里；做完一条就删掉，并在 `CHANGELOG.md` 记一行。每条写现象、查到的原因、动手时要注意的；细节多的写在对应规格或分册，这里只放链接。改界面的照例先出设计稿。

## 问题

暂无。

## 改进

### 面向用户的 README 和同步服务一键部署（2026-12-09 所有者定：等剩下的功能做完一起做）

- 2026-11-05 写到一半的草稿在 worktree `.claude/worktrees/readme-users`（分支 `worktree-readme-users`，基于 2026-10-28 的主线，全部未提交）。草稿内容：`README.md` 改写成给用户看的介绍（功能、下载安装、首次打开怎么放行、快速上手）；同步服务加「Deploy to Cloudflare」一键部署（`services/sync/package.json` 的 `predeploy` 和 `cloudflare.bindings` 里两项机密的填写说明、新文件 `services/sync/.dev.vars.example`，`docs/handbook/sync-service.md` 补说明）。
- 动手时以当时的主线为准重写，草稿只作参考：功能列表照 `CHANGELOG.md` 补全；先查 GitHub 上有没有发布过 Release，没有就不能写「下载安装」；README 是对外公开的，写法由所有者定。做完后那个 worktree 可以删。

### 机密不经过前端（2026-12-16 所有者批准方案，开放给别人用之前做）

- 规格：[secrets-backend.md](specs/secrets-backend.md)，分四步，两个拍板点都已定。
- 会改三个平台的连接主路径，动手时别和其他改连接的工作同时进行。
