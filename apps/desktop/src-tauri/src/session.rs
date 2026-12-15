//! 会话管理：每个 SSH 会话一个按序执行的终端操作队列，外加共享的连接句柄。
//!
//! Tauri 的 async 命令在多线程运行时上并发执行，连续两次 write 可能被调换顺序。
//! 所以终端操作只把请求投进队列，由会话专属的任务按投递顺序执行。
//! 监控和 SFTP 走各自的 channel，不经过这个队列，直接用 [`SessionManager::connection`]。
//! 终端输出的回执（[`SessionManager::ack`]）也不进队列，原因见 [`ssh_core::OutputAck`]。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ssh_core::{
    Auth, Charset, ConnectConfig, Connection, HostKeyCheck, KbdAnswers, KbdQuestion, KbdRequest, MonitorDetail,
    MonitorHandle, MonitorSnapshot, OutputAck, Prompter, ShellEvent, SystemInfo,
};
use tokio::sync::{mpsc, oneshot};

use crate::transfer::RecentKeys;

pub type SessionId = String;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Ssh(#[from] ssh_core::Error),
    #[error("会话不存在或已关闭")]
    NotFound,
    /// 连接中途被取消（[`SessionManager::cancel_connect`]）
    #[error("连接已取消")]
    Cancelled,
}

pub struct ConnectParams {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    pub cols: u32,
    pub rows: u32,
    /// 服务器指纹记录，OpenSSH known_hosts 格式；对不上时连接在发密码前中止（ssh_core::Error::HostKey）
    pub known_hosts: String,
    pub options: SessionOptions,
}

/// 键盘交互认证要问用户时调：提问的编号和内容。界面回答后调 [`SessionManager::answer`]
pub type OnQuestion = Box<dyn Fn(u64, KbdRequest) + Send + Sync>;

/// 连接的其余设置：连接“高级”页的心跳、终端类型、字符编码（docs/specs/advanced-options.md），
/// 键盘交互认证时怎么问用户（docs/specs/keyboard-interactive.md）。都不给就是默认值
#[derive(Default)]
pub struct SessionOptions {
    /// 心跳间隔（秒），0 表示不发；None 用内核的默认值
    pub keepalive_secs: Option<u32>,
    /// TERM，只接受 ssh_core::TERM_TYPES 里的；None 是第一种（xterm-256color）
    pub term: Option<String>,
    pub charset: Charset,
    /// None 时服务器要人回答的提问会报错（内核没有 prompter）
    pub on_question: Option<OnQuestion>,
    /// 允许旧加密算法（docs/specs/legacy-algorithms.md）
    pub legacy_algorithms: bool,
}

pub struct Connected {
    pub id: SessionId,
    pub fingerprint: Option<String>,
    /// 这次连接用到的旧算法，没用到为空
    pub legacy: Vec<ssh_core::LegacyAlgorithm>,
}

enum Op {
    Write(Vec<u8>),
    Resize(u32, u32),
    Close,
}

struct Entry {
    ops: mpsc::UnboundedSender<Op>,
    output: OutputAck,
    conn: Arc<Connection>,
    /// 正在跑的监控采样；会话移除时一起丢弃，循环随之停止
    monitor: Option<MonitorHandle>,
    /// 界面要的采样详情。记在会话上，采样（重新）开始时带上：
    /// 前端的两次 invoke 到达顺序没有保证，改详情可能比开始采样先到
    detail: MonitorDetail,
}

#[derive(Default)]
pub struct SessionManager {
    sessions: Arc<Mutex<HashMap<SessionId, Entry>>>,
    next_id: AtomicU64,
    /// 正在连接、可以取消的（键由前端给）
    pending: Mutex<HashMap<String, oneshot::Sender<()>>>,
    /// 取消比连接请求先到的（两次 invoke 的到达顺序没有保证）
    cancelled_early: RecentKeys,
    /// 等界面回答的提问（键盘交互认证），键是发给界面的编号。那次连接结束时它的条目都删掉
    questions: Arc<Mutex<HashMap<u64, oneshot::Sender<Option<KbdAnswers>>>>>,
    next_question: Arc<AtomicU64>,
}

impl SessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// 建立连接、登录并打开 shell。远端输出和退出事件通过 `on_event` 送出，`Exit` 之后不再有事件。
    /// 输出显示完要调 [`Self::ack`] 回执，否则积压到上限后就不再送新的输出。
    /// 内部会 spawn 任务，必须在 tokio 运行时里调用。
    /// TCP、SSH 握手、认证各有时限（ssh_core::connect_tcp、ssh_core::ConnectConfig），超时报中文错误
    pub async fn connect<F>(&self, params: ConnectParams, on_event: F) -> Result<Connected, Error>
    where
        F: Fn(ShellEvent) + Send + 'static,
    {
        self.connect_cancellable(None, params, on_event).await
    }

    /// 同 [`Self::connect`]；`key` 有值时可以用 [`Self::cancel_connect`] 中途取消（关掉还在连接的标签）。
    /// 取消时连接任务连同 russh 的后台任务一起结束，返回 [`Error::Cancelled`]
    pub async fn connect_cancellable<F>(&self, key: Option<&str>, params: ConnectParams, on_event: F) -> Result<Connected, Error>
    where
        F: Fn(ShellEvent) + Send + 'static,
    {
        let Some(key) = key else {
            return self.open(params, on_event).await;
        };
        if self.cancelled_early.take(key) {
            return Err(Error::Cancelled);
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(key.to_string(), tx);
        let result = tokio::select! {
            r = self.open(params, on_event) => r,
            Ok(()) = rx => Err(Error::Cancelled),
        };
        self.pending.lock().unwrap().remove(key);
        result
    }

    /// 取消 `key` 那次连接。已经连上的不管（界面拿到会话后自己关）；还没开始的记下，开始时直接取消
    pub fn cancel_connect(&self, key: &str) {
        match self.pending.lock().unwrap().remove(key) {
            Some(tx) => {
                let _ = tx.send(());
            }
            None => self.cancelled_early.push(key),
        }
    }

    async fn open<F>(&self, params: ConnectParams, on_event: F) -> Result<Connected, Error>
    where
        F: Fn(ShellEvent) + Send + 'static,
    {
        let options = params.options;
        let term = ssh_core::term_type(options.term.as_deref().unwrap_or(ssh_core::TERM_TYPES[0]))?;
        let stream = ssh_core::connect_tcp(&params.host, params.port).await?;
        let mut cfg = ConnectConfig::new(HostKeyCheck::KnownHosts {
            host: params.host.clone(),
            port: params.port,
            known_hosts: params.known_hosts,
        });
        if let Some(secs) = options.keepalive_secs {
            cfg.set_keepalive_secs(secs);
        }
        cfg.legacy_algorithms = options.legacy_algorithms;
        if let Some(ask) = options.on_question {
            let (prompter, questions) = Prompter::new();
            cfg.prompter = Some(prompter);
            self.forward_questions(questions, ask);
        }
        let conn = Arc::new(Connection::connect(stream, &params.user, params.auth, &cfg).await?);
        // 提问的通道到这里关掉：转交提问的任务随之结束、清掉它留下的条目
        drop(cfg);
        let fingerprint = conn.host_key_fingerprint().map(str::to_owned);
        let legacy = conn.legacy_algorithms();
        let (shell, mut events) = conn
            .open_shell_with(term, options.charset, params.cols, params.rows)
            .await?;

        let id = format!("s{}", self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
        let (tx, mut rx) = mpsc::unbounded_channel();
        self.sessions.lock().unwrap().insert(
            id.clone(),
            Entry {
                ops: tx,
                output: shell.output_ack(),
                conn: conn.clone(),
                monitor: None,
                detail: MonitorDetail::default(),
            },
        );

        // 操作队列。Close 断开整条连接，shell 随之收到 Exit
        let op_id = id.clone();
        tokio::spawn(async move {
            while let Some(op) = rx.recv().await {
                let result = match op {
                    Op::Write(data) => shell.write(&data).await,
                    Op::Resize(cols, rows) => shell.resize(cols, rows).await,
                    Op::Close => {
                        if let Err(e) = conn.disconnect().await {
                            log::debug!("[{op_id}] 断开时出错：{:?}", e.to_string());
                        }
                        break;
                    }
                };
                if let Err(e) = result {
                    log::warn!("[{op_id}] 操作失败，关闭会话：{:?}", e.to_string());
                    let _ = conn.disconnect().await;
                    break;
                }
            }
        });

        // 事件转发；会话结束后从表里移除，队列任务随之收到 None 退出，监控也一起停
        let sessions = self.sessions.clone();
        let ev_id = id.clone();
        tokio::spawn(async move {
            while let Some(ev) = events.recv().await {
                let exited = matches!(ev, ShellEvent::Exit { .. });
                on_event(ev);
                if exited {
                    break;
                }
            }
            sessions.lock().unwrap().remove(&ev_id);
            log::info!("[{ev_id}] 会话结束");
        });

        log::info!("[{id}] 已连接 {:?}:{}", params.host, params.port);
        Ok(Connected { id, fingerprint, legacy })
    }

    /// 把内核的提问编上号交给 `ask`（界面），回答经 [`Self::answer`] 送回。连接结束（`cfg` 丢掉）后
    /// `questions` 读到 None，这里删掉这次连接留下的条目，界面迟到的回答被忽略
    fn forward_questions(&self, mut questions: mpsc::UnboundedReceiver<KbdQuestion>, ask: OnQuestion) {
        let table = self.questions.clone();
        let seq = self.next_question.clone();
        tokio::spawn(async move {
            let mut mine = Vec::new();
            while let Some(q) = questions.recv().await {
                let id = seq.fetch_add(1, Ordering::Relaxed) + 1;
                table.lock().unwrap().insert(id, q.reply);
                mine.push(id);
                ask(id, q.request);
            }
            let mut table = table.lock().unwrap();
            for id in mine {
                table.remove(&id);
            }
        });
    }

    /// 界面回答了编号 `id` 的提问，None 是点了取消。那次连接已经结束（超时、取消）的不管
    pub fn answer(&self, id: u64, answers: Option<KbdAnswers>) {
        let reply = self.questions.lock().unwrap().remove(&id);
        if let Some(reply) = reply {
            let _ = reply.send(answers);
        }
    }

    pub fn write(&self, id: &str, data: Vec<u8>) -> Result<(), Error> {
        self.send(id, Op::Write(data))
    }

    pub fn resize(&self, id: &str, cols: u32, rows: u32) -> Result<(), Error> {
        self.send(id, Op::Resize(cols, rows))
    }

    /// 界面显示完了 `bytes` 字节输出
    pub fn ack(&self, id: &str, bytes: usize) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        entry.output.ack(bytes);
        Ok(())
    }

    pub fn close(&self, id: &str) -> Result<(), Error> {
        // 输出暂停着的时候 russh 处理不了断开请求，先放开；之后的输出界面也不会再看
        if let Some(entry) = self.sessions.lock().unwrap().get(id) {
            entry.output.release();
        }
        self.send(id, Op::Close)
    }

    /// 会话底层的连接，给监控和 SFTP 用
    pub fn connection(&self, id: &str) -> Result<Arc<Connection>, Error> {
        let sessions = self.sessions.lock().unwrap();
        sessions
            .get(id)
            .map(|e| e.conn.clone())
            .ok_or(Error::NotFound)
    }

    /// 开始监控采样，快照通过 `on_snapshot` 送出。同一会话再次调用会替换掉之前的采样。
    /// 内部会 spawn 任务，必须在 tokio 运行时里调用；写成 async 是为了让同步的 Tauri 命令
    /// （跑在主线程、没有运行时）调不了它，否则一开监控整个应用就崩。
    pub async fn start_monitor<F>(&self, id: &str, interval: Duration, on_snapshot: F) -> Result<(), Error>
    where
        F: Fn(MonitorSnapshot) + Send + 'static,
    {
        let (conn, detail) = {
            let sessions = self.sessions.lock().unwrap();
            let entry = sessions.get(id).ok_or(Error::NotFound)?;
            (entry.conn.clone(), entry.detail)
        };
        let (handle, mut rx) = conn.watch_monitor(interval, detail);
        tokio::spawn(async move {
            while let Some(snap) = rx.recv().await {
                on_snapshot(snap);
            }
        });
        let mut sessions = self.sessions.lock().unwrap();
        let entry = sessions.get_mut(id).ok_or(Error::NotFound)?;
        // 取详情和存句柄之间界面又改了详情：以最新的为准（一样的话不会多采）
        handle.set_detail(entry.detail);
        entry.monitor = Some(handle);
        Ok(())
    }

    /// 改监控采样顺带多取哪些数据（全部进程、网络连接），在跑的采样马上按新的采一次；
    /// 没在采样时只记下来，下次开始采样时用
    pub fn set_monitor_detail(&self, id: &str, detail: MonitorDetail) -> Result<(), Error> {
        let mut sessions = self.sessions.lock().unwrap();
        let entry = sessions.get_mut(id).ok_or(Error::NotFound)?;
        entry.detail = detail;
        if let Some(monitor) = &entry.monitor {
            monitor.set_detail(detail);
        }
        Ok(())
    }

    /// 取一次系统信息（发行版、内核、CPU 型号）
    pub async fn system_info(&self, id: &str) -> Result<SystemInfo, Error> {
        let conn = self.connection(id)?;
        Ok(conn.system_info().await?)
    }

    pub fn stop_monitor(&self, id: &str) -> Result<(), Error> {
        let mut sessions = self.sessions.lock().unwrap();
        let entry = sessions.get_mut(id).ok_or(Error::NotFound)?;
        entry.monitor = None;
        Ok(())
    }

    /// 会话要换窗口（暂停推送时）：停掉监控、详情复位。进程、网络这些信息页不跟过去，新窗口接上后按需要重开监控
    pub fn quiet_monitor(&self, id: &str) -> Result<(), Error> {
        let mut sessions = self.sessions.lock().unwrap();
        let entry = sessions.get_mut(id).ok_or(Error::NotFound)?;
        entry.monitor = None;
        entry.detail = MonitorDetail::default();
        Ok(())
    }

    /// 监控在不在采、采样时顺带取哪些详情（测试、排查用）
    pub fn monitor_status(&self, id: &str) -> Result<(bool, MonitorDetail), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        Ok((entry.monitor.is_some(), entry.detail))
    }

    fn send(&self, id: &str, op: Op) -> Result<(), Error> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(id).ok_or(Error::NotFound)?;
        entry.ops.send(op).map_err(|_| Error::NotFound)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ssh_core::KbdPrompt;

    fn request() -> KbdRequest {
        KbdRequest {
            name: String::new(),
            instructions: String::new(),
            prompts: vec![KbdPrompt { prompt: "Verification code: ".into(), echo: false }],
        }
    }

    /// 提问编上号交给界面，回答送回内核；连接结束后表里不留条目，迟到的回答被忽略
    #[tokio::test]
    async fn questions_are_forwarded_and_cleaned_up() {
        let manager = SessionManager::new();
        let (prompter, questions) = Prompter::new();
        let (tx, mut asked) = mpsc::unbounded_channel();
        manager.forward_questions(questions, Box::new(move |id, req| tx.send((id, req)).unwrap()));

        let reply = prompter.ask(request()).unwrap();
        let (id, got) = asked.recv().await.unwrap();
        assert_eq!(got, request());
        manager.answer(id, Some(KbdAnswers::new(vec!["123456".into()])));
        assert_eq!(reply.await.unwrap().map(|a| a.len()), Some(1));

        // 取消
        let reply = prompter.ask(request()).unwrap();
        let (id, _) = asked.recv().await.unwrap();
        assert_ne!(id, 0);
        manager.answer(id, None);
        assert!(reply.await.unwrap().is_none());

        // 问着的时候连接结束了
        let reply = prompter.ask(request()).unwrap();
        let (late, _) = asked.recv().await.unwrap();
        drop(prompter);
        assert!(reply.await.is_err(), "连接结束后不再等回答");
        manager.answer(late, Some(KbdAnswers::new(vec!["x".into()])));
        assert!(manager.questions.lock().unwrap().is_empty());
    }
}
