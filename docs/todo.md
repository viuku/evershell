# 待办

> 所有者提的、还没排期的问题和改进。动手前先看这里；做完一条就删掉，并在 `CHANGELOG.md` 记一行。每条写现象、查到的原因、动手时要注意的；细节多的写在对应规格或分册，这里只放链接。改界面的照例先出设计稿。

## 问题

暂无。

## 改进

### 远程桌面：连接 Windows 桌面（2026-11-28 所有者提）

- 早就在计划里：[requirements.md](requirements.md) 第 3.2 节「远程桌面：RDP（Windows）和 VNC」，排在 M4；第 7 节定了 RDP 用 IronRDP。
- 所有者说网上现成的代码多，可以直接抄。路线是把 IronRDP 当依赖用，而不是把代码复制进来：它是 Devolutions 开源的 Rust 库，MIT 或 Apache-2.0 双协议，和本仓库的 GPL-3.0 兼容；也能编成 WASM，网页版可以用（中转要支持 RDCleanPath，见需求第 5 节）。从别的项目复制代码，先照 [licensing.md](handbook/licensing.md) 看协议。（以上 2026-11-28 记，动手前核对。）
- 什么时候做由所有者定（现在在 M1，排期可以调）。动手前要：现查 IronRDP 的版本和支持到哪一步（画面、剪贴板、声音、网关）；写规格（连接怎么存、Windows 密码进保险箱、NLA、画面放在标签页还是独立窗口）；界面出设计稿；新依赖照 [architecture.md](handbook/architecture.md#加依赖的门槛) 的门槛走，并请所有者批准。
