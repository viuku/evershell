//! 替身：上游的 `winsvc/`（airhand 自己的系统服务、`--agent` 会话进程、托盘和服务之间的命名管道）。
//!
//! 被控端代码只问「我是不是系统服务里的被控端」（`is_agent`）：是的话剪贴板里的文件要交给托盘以登录用户的身份读写。
//! 第 ③ 块的 `--run` 以登录用户的身份在前台运行，不是；系统服务和会话进程是第 ④ 块自己写（不用上游的这一套），
//! 到时候这里改成真的判断，剪贴板文件的做法一起定。

/// 是不是系统服务以 SYSTEM 身份启动的会话进程。`--run` 不是
pub fn is_agent() -> bool {
    false
}

/// 上游的 `winsvc::clip`：服务里的被控端经托盘读写剪贴板里的文件。`is_agent` 为 false 时一个都不会被调用
pub mod clip {
    use std::path::PathBuf;
    use std::sync::Arc;

    use airhand_link::files::{Provider, RemoteOffer};

    /// 托盘读到的「本机剪贴板里复制的文件」：没有托盘
    pub fn copied_files() -> Option<Result<Option<Vec<PathBuf>>, arboard::Error>> {
        None
    }

    /// 托盘替服务把对方的文件放进剪贴板：没有托盘，告诉对方放不了（等于放好了）
    pub fn place(offer: RemoteOffer) {
        offer.ready();
    }

    pub fn withdraw(_key: u64) {}

    /// 托盘以登录用户的身份读本机的文件：没有托盘，不公告
    pub async fn provider(_paths: Vec<PathBuf>) -> Option<Arc<dyn Provider>> {
        None
    }
}
