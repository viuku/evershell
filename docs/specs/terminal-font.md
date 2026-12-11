# 终端字体选择

> 2026-12-11。所有者 2026-12-11 定稿：「外观」面板里加一个字体下拉框（设计稿第 3 版的方案 A，设计稿链接和与设计稿的差异见 [docs/design/README.md](../design/README.md#正式界面和设计稿的差异)）。

## 问题

终端字体写死在代码里（`"SF Mono", Menlo, Monaco, …`），用户换不了。`docs/requirements.md` 的 M1 范围里有「字体设置」。

## 方案

### 界面

- 「外观」面板里，原来和颜色放在一行的「字号」挪出来，和新的「字体」下拉框放在同一行。
- 下拉列表：第一项「系统默认」（就是现在的字体），下面是这台电脑上装的等宽字体，按名字排序。每个字体名用它自己的字体显示。当前选中的打勾。
- 选过的字体后来卸载了：列表里显示「{字体名}（未安装）」，终端按浏览器的规则退回系统默认字体，不报错。
- 字体里没有的字（比如中文）由系统自动补，不另设中文字体。
- 选了立即生效，对所有会话生效，和字号一样存在本机、不同步。

### 怎么找出装了哪些等宽字体

两条路，平台差异走 `SshBackend` 的一个可选方法（跨平台守则 1）：

```ts
/** 本机装的等宽字体的名字（CSS 里能直接用的字体族名）。平台列不出时返回 null，界面改用 core/fonts.ts 的检测 */
listFonts?(): Promise<string[] | null>;
```

1. **桌面端（Mac）**：新 Tauri 命令 `local_monospace_fonts`，用 AppKit 的 `NSFontManager.availableFontNamesWithTraits(NSFixedPitchFontMask)` 列出等宽字体，再取每个字体的族名（`NSFont.familyName`），去重、去掉 `.` 开头的系统内部字体、排序。`NSFontManager` 只能在主线程用，命令里照 `local_pick_key_file` 的写法 `run_on_main_thread` 加 oneshot。用已有依赖 `objc2-app-kit`，只多开 `NSFontManager`、`NSFont` 两个特性，不加新依赖。Windows、Linux 版先返回 `null`。
   - **界面再筛一遍（2026-12-11 实测后加）**：macOS 报成等宽的不一定真等宽。Osaka 族里只有 Osaka-Mono 一个字面等宽，族名 `Osaka` 选中的却是不等宽的 Regular；兰亭黑（Lantinghei）被标成等宽，拉丁字母其实不等宽。所以界面拿到名单后，用下面第 2 条的 `iiiiiiii` / `WWWWWWWW` 比较按族名再量一遍，不等宽的去掉（网页视图里用不了的名字会退回 serif，也一起去掉）；还用数据格式里的规则校验名字，不合规的去掉。macOS 不报 Courier，所以再把候选名单的检测结果并进来。平台返回 null、出错、空列表或筛完一个不剩时，只用检测结果。
2. **网页端，以及 `listFonts` 返回 null 时**：浏览器不让网页列出装了哪些字体（Chrome 的 Local Font Access 要权限，Safari 不支持），所以对一份几十个常见等宽字体的候选名单逐个检测（`core/fonts.ts` 的 `detectMonospaceFonts`）：用画布量一串字符的宽度，指定该字体时和三种通用字体（monospace、serif、sans-serif）中任一种量出来不一样，就算装了；再比 `iiiiiiii` 和 `WWWWWWWW` 一样宽，才算等宽。量宽度的函数从外面传进去，纯逻辑有单元测试。

字体列表在打开「外观」面板时读，读到的结果留在内存里，下次打开先显示上次的、再换成新读的。读取失败时退回检测名单的结果。

放弃的方案：
- **加 `fontdb` 之类的字体库**（参考项目 meatshell 用的）：能跨平台，但多一个依赖，Mac 上 AppKit 已经够用。做 Windows 版时再看。
- **只用检测名单，桌面端也不列**：所有者要的是「列出电脑上装的全部等宽字体」，名单之外的字体（比如自己装的冷门字体）会漏掉。

### 数据格式

`evershell.terminal-appearance.v1` 里加一个字段 `fontFamily: string | null`，`null`（或没有这一项）就是系统默认。读的时候校验：不是字符串、去掉首尾空白后为空、超过 100 个字符、带控制字符的，都当成 `null`。

- **不升版本、不迁移**：旧数据没有这一项，读成 `null`，和现在的样子一样。
- **旧版本读到新数据**：旧版本的校验会丢掉不认识的字段，之后它再保存外观时字体回到系统默认。只影响本机偏好，不丢别的数据，可以接受。
- 存的是字体族名，拼进终端的字体设置时加引号、转义引号和反斜杠，后面接原来的默认字体作为退路（`core/terminal-appearance.ts` 的 `terminalFontStack`）。

### 终端里怎么换

`TerminalLook` 多一项 `fontFamily`（拼好的整串），`SessionManager.applyLook` 改每个终端的 `options.fontFamily`，和字号一样；xterm 换字体后会重新量字宽，`applyLook` 末尾原有的 `fit` 会按新字宽重算行列数。

## 对其他平台的影响

- 网页版：走检测名单。
- Windows、Linux 桌面版：`local_monospace_fonts` 先返回 `null`，同网页版。以后可以用系统接口列全。
- 手机版：同网页版的做法，名单里补手机自带的等宽字体。

## 怎么测

- 单元测试：`detectMonospaceFonts`（装了的等宽字体列出、没装的不列、装了但不等宽的不列，用假的量宽度函数）；`terminalFontStack` 的引号和转义；外观的校验（旧数据没有 `fontFamily`、各种非法值）；下拉列表的选项（系统默认在最前、按名字排序、选过但没装的加「（未安装）」）。
- 桌面端：`local_monospace_fonts` 里去重、过滤、排序的部分是纯函数，有 Rust 单元测试；调 AppKit 的部分要在桌面端里看，列表请所有者打开「外观」看一眼。
- 网页版 `?mock`：选几个字体看终端换过去，深色、浅色各看一遍。
