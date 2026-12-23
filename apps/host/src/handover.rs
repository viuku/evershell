//! 把远程桌面的会话接到屏幕上：碰系统接口的那一层。能不能接、先后顺序都在 hp-host 的 `handover`（纯逻辑，有测试），
//! 这里只负责如实地读、照着做：
//!
//! - [`Windows`]：服务里用。枚举会话、在目标会话里起一次性的小进程读口令、调 `WTSConnectSessionW`；
//! - [`disconnect`]、[`locked`]、[`logon_time`]：接管以后没有人来时的退路和它要看的（规则在 hp-host 的 `guard`）；
//! - [`probe_main`]：那个小进程，即 `evershell-host --handover-probe`。以**会话里登录用户的身份**运行，只做一件事：
//!   读虚拟盘上那个固定名字的口令文件，写到标准输出（服务给的匿名管道），退出。不接受参数。
//!
//! **口令文件只经远程桌面的设备重定向器打开**，不写成 `\\tsclient\…`：普通的 UNC 路径由系统挨个问各个网络组件，远程桌面
//! 那一个不认（没开驱动器重定向）时会接着去局域网里找叫 `tsclient` 的电脑，谁冒充这个名字都能把文件递过来，第二道
//! 核对就形同虚设，还会把登录用户的凭据应答发出去。直接写重定向器的设备名就只会交给它，不经过挨个问的那一步
//! （微软文档「MUP Changes in Microsoft Windows Vista」）。

use std::fs::File;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use hp_control::{HANDOVER_DRIVE, HANDOVER_FILE, HANDOVER_TEXT_LEN};
use hp_enroll::policy::Sid;
use hp_host::handover::{Session, Snapshot, System, Target, User};
use tracing::warn;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_NO_TOKEN, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0,
};
use windows::Win32::Security::{
    GetLengthSid, GetTokenInformation, IsValidSid, TOKEN_INFORMATION_CLASS, TOKEN_USER, TokenSessionId, TokenUser,
};
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::Pipes::{CreatePipe, PeekNamedPipe};
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTS_CURRENT_SERVER_HANDLE, WTS_INFO_CLASS, WTS_SESSION_INFOW, WTSActive, WTSClientProtocolType,
    WTSConnectSessionW, WTSDisconnectSession, WTSEnumerateSessionsW, WTSFreeMemory, WTSGetActiveConsoleSessionId, WTSINFOEX_LEVEL1_W, WTSINFOEXW,
    WTSQuerySessionInformationW, WTSQueryUserToken, WTSSessionInfoEx, WTSUserName,
};
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcessId, GetExitCodeProcess, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, STARTUPINFOW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows::core::{HSTRING, PWSTR, w};

/// 小进程的命令行开关
pub const PROBE_ARG: &str = "--handover-probe";
/// 小进程最多跑多久。网络重定向器可能卡住，到时候杀掉
const PROBE_LIMIT: Duration = Duration::from_secs(10);
/// 最多收多少字节：比口令多一个，多出来的让核对那一步看得出来
const READ_MAX: usize = HANDOVER_TEXT_LEN + 1;

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

/// 服务里用的那一个
pub struct Windows<F, W, R> {
    /// 发请求的主控端公钥的前几位（日志里用）
    pub who: String,
    /// 起好了的会话进程在哪个会话里
    pub agent: F,
    /// 让没人连上时锁屏的兜底看着这个会话（见 hp-host 的 `Guard::begin`）
    pub watch: W,
    /// 告诉兜底：接管那一步返回了
    pub returned: R,
}

impl<F: Fn() -> Option<u32>, W: Fn(&Target) -> Result<(), String>, R: Fn(u32)> System for Windows<F, W, R> {
    fn snapshot(&mut self) -> Result<Snapshot, String> {
        snapshot().map_err(|e| format!("{e:#}"))
    }

    fn read_token(&mut self, target: &Target, owner: &Sid, cancelled: &dyn Fn() -> bool) -> Result<Vec<u8>, String> {
        let until = Instant::now() + PROBE_LIMIT;
        launch(target.session, owner)
            .and_then(|(process, output)| collect(&process, &output, until, cancelled))
            .map_err(|e| format!("无法读取虚拟盘上的口令：{e:#}"))
    }

    fn watch(&mut self, t: &Target) -> Result<(), String> {
        (self.watch)(t)
    }

    fn connect_returned(&mut self, t: &Target) {
        (self.returned)(t.session)
    }

    fn connect(&mut self, t: &Target) -> Result<(), String> {
        warn!(key = %self.who, session = t.session, console = t.console, "按主控端的请求，把它的远程桌面会话接到屏幕上");
        // 系统身份、空密码。最后一个参数：等做完再返回
        unsafe { WTSConnectSessionW(t.session, t.console, w!(""), true) }.map_err(|e| format!("WTSConnectSession：{e}"))
    }

    fn console(&mut self) -> u32 {
        unsafe { WTSGetActiveConsoleSessionId() }
    }
    fn agent_session(&mut self) -> Option<u32> {
        (self.agent)()
    }
    fn now(&mut self) -> Instant {
        Instant::now()
    }
    fn pause(&mut self, d: Duration) {
        std::thread::sleep(d);
    }
}

// ───────────────────────── 会话清单 ─────────────────────────

fn snapshot() -> Result<Snapshot> {
    let console = unsafe { WTSGetActiveConsoleSessionId() };
    let mut sessions = Vec::new();
    for (id, state) in enumerate()? {
        let mut s = Session {
            id,
            state: Some(state),
            protocol: None,
            user: User::Unknown,
            flags: None,
            logon_time: 0,
            connect_time: 0,
        };
        // 不是活动的一律不接，不用再问
        if state == WTSActive.0 {
            s.protocol = query(id, WTSClientProtocolType).and_then(|b| b.read::<u16>());
            s.user = user_of(id);
            if let Some(info) = query(id, WTSSessionInfoEx).and_then(|b| b.read::<WTSINFOEXW>())
                && info.Level == 1
            {
                let info = unsafe { info.Data.WTSInfoExLevel1 };
                // 和枚举时的不一致（正在变）：当作不知道
                if info.SessionId != id || info.SessionState.0 != state {
                    s.state = None;
                }
                s.flags = Some(info.SessionFlags);
                s.logon_time = info.LogonTime;
                s.connect_time = info.ConnectTime;
            }
        }
        sessions.push(s);
    }
    let console_user = user_of(console);
    ensure!(unsafe { WTSGetActiveConsoleSessionId() } == console, "屏幕上的会话正在切换");
    Ok(Snapshot { console, console_user, sessions })
}

fn enumerate() -> Result<Vec<(u32, i32)>> {
    let mut info: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count = 0u32;
    unsafe {
        WTSEnumerateSessionsW(Some(WTS_CURRENT_SERVER_HANDLE), 0, 1, &mut info, &mut count).context("WTSEnumerateSessions")?;
        ensure!(!info.is_null(), "WTSEnumerateSessions 没有给出清单");
        let list = std::slice::from_raw_parts(info, count as usize).iter().map(|s| (s.SessionId, s.State.0)).collect();
        WTSFreeMemory(info.cast());
        Ok(list)
    }
}

/// 会话锁着没有。读不到是 `None`
pub fn locked(session: u32) -> Option<bool> {
    hp_host::handover::is_locked(session_info(session)?.SessionFlags)
}

/// 会话的登录时刻。会话没了、没有人登录、读不到是 `None`
pub fn logon_time(session: u32) -> Option<i64> {
    session_info(session).map(|i| i.LogonTime).filter(|t| *t > 0)
}

/// 断开会话：屏幕回到登录界面，会话里的程序都还在，重新登录要密码。锁不了屏时的退路，不需要会话进程。
/// 只断屏幕上的那个：不在屏幕上的可能正被人用远程桌面连着。不等它做完（调用方会接着看）
pub fn disconnect(session: u32) -> Result<(), String> {
    if unsafe { WTSGetActiveConsoleSessionId() } != session {
        return Err("该会话不在屏幕上".into());
    }
    unsafe { WTSDisconnectSession(Some(WTS_CURRENT_SERVER_HANDLE), session, false) }
        .map_err(|e| format!("WTSDisconnectSession：{e}"))
}

fn session_info(session: u32) -> Option<WTSINFOEX_LEVEL1_W> {
    let info = query(session, WTSSessionInfoEx).and_then(|b| b.read::<WTSINFOEXW>())?;
    if info.Level != 1 {
        return None;
    }
    let info = unsafe { info.Data.WTSInfoExLevel1 };
    (info.SessionId == session).then_some(info)
}

/// `WTSQuerySessionInformation` 给的一块内存
struct Buffer(PWSTR, usize);
impl Drop for Buffer {
    fn drop(&mut self) {
        unsafe { WTSFreeMemory(self.0.0.cast()) }
    }
}
impl Buffer {
    /// 够长才读。只用于全是数字的结构
    fn read<T: Copy>(&self) -> Option<T> {
        (self.1 >= size_of::<T>()).then(|| unsafe { self.0.0.cast::<T>().read_unaligned() })
    }
}

fn query(session: u32, class: WTS_INFO_CLASS) -> Option<Buffer> {
    let mut p = PWSTR::null();
    let mut len = 0u32;
    unsafe { WTSQuerySessionInformationW(Some(WTS_CURRENT_SERVER_HANDLE), session, class, &mut p, &mut len) }.ok()?;
    (!p.is_null()).then_some(Buffer(p, len as usize))
}

/// 会话里登录的是谁。「没有人」要两处都这么说才算：没有用户令牌，用户名也是空的（正在登录时用户名先有、令牌后有）
fn user_of(session: u32) -> User {
    match user_token(session) {
        Ok(t) => token_user(t.0).map_or(User::Unknown, User::Is),
        Err(e) if e.code() == ERROR_NO_TOKEN.to_hresult() => match query(session, WTSUserName).and_then(|b| b.read::<u16>()) {
            Some(0) => User::Nobody,
            _ => User::Unknown,
        },
        Err(_) => User::Unknown,
    }
}

fn user_token(session: u32) -> windows::core::Result<Owned> {
    let mut token = HANDLE::default();
    unsafe { WTSQueryUserToken(session, &mut token)? };
    Ok(Owned(token))
}

/// 令牌里的一项信息，按 8 字节对齐
fn token_info(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Option<Vec<u64>> {
    let mut len = 0u32;
    // 第一次只是问要多大
    let _ = unsafe { GetTokenInformation(token, class, None, 0, &mut len) };
    if len == 0 {
        return None;
    }
    let mut buf = vec![0u64; (len as usize).div_ceil(8)];
    unsafe { GetTokenInformation(token, class, Some(buf.as_mut_ptr().cast()), len, &mut len) }.ok()?;
    Some(buf)
}

fn token_user(token: HANDLE) -> Option<Sid> {
    let buf = token_info(token, TokenUser)?;
    if buf.len() * 8 < size_of::<TOKEN_USER>() {
        return None;
    }
    unsafe {
        let sid = (*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if sid.0.is_null() || !IsValidSid(sid).as_bool() {
            return None;
        }
        Sid::from_bytes(std::slice::from_raw_parts(sid.0.cast::<u8>(), GetLengthSid(sid) as usize))
    }
}

// ───────────────────────── 起小进程、收结果 ─────────────────────────

/// 用户的环境变量
struct EnvBlock(*mut core::ffi::c_void);
impl Drop for EnvBlock {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyEnvironmentBlock(self.0);
        }
    }
}

/// 进程的属性表：只放一项「能继承哪些句柄」
struct Attrs(Vec<usize>);
impl Attrs {
    fn new() -> Result<Self> {
        let mut size = 0usize;
        // 第一次只是问要多大
        let _ = unsafe { InitializeProcThreadAttributeList(None, 1, None, &mut size) };
        let mut buf = vec![0usize; size.div_ceil(size_of::<usize>()).max(1)];
        let list = LPPROC_THREAD_ATTRIBUTE_LIST(buf.as_mut_ptr().cast());
        unsafe { InitializeProcThreadAttributeList(Some(list), 1, None, &mut size) }
            .context("InitializeProcThreadAttributeList")?;
        Ok(Self(buf))
    }
    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        LPPROC_THREAD_ATTRIBUTE_LIST(self.0.as_mut_ptr().cast())
    }
}
impl Drop for Attrs {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()) }
    }
}

/// 在 `session` 里以登录用户的身份起小进程，返回（进程, 它的标准输出的读端）。令牌就是那个会话的用户令牌（开着「用户账户
/// 控制」时没有提升），核对过是 `owner`、确实属于这个会话；取不到就不起，**不退回系统身份**。只继承标准输出一个句柄
fn launch(session: u32, owner: &Sid) -> Result<(Owned, Owned)> {
    let token = user_token(session).context("WTSQueryUserToken")?;
    ensure!(token_user(token.0).as_ref() == Some(owner), "会话的用户变了");
    let in_session = token_info(token.0, TokenSessionId).map(|b| b[0] as u32);
    ensure!(in_session == Some(session), "用户令牌不属于这个会话");

    let (mut r, mut w) = (HANDLE::default(), HANDLE::default());
    unsafe { CreatePipe(&mut r, &mut w, None, 0) }.context("CreatePipe")?;
    let (output, child_out) = (Owned(r), Owned(w));
    unsafe { SetHandleInformation(child_out.0, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }.context("SetHandleInformation")?;

    let mut env = EnvBlock(std::ptr::null_mut());
    unsafe { CreateEnvironmentBlock(&mut env.0, Some(token.0), false) }.context("CreateEnvironmentBlock")?;

    // 建进程之前一直要有效
    let handles = [child_out.0];
    let mut attrs = Attrs::new()?;
    unsafe {
        UpdateProcThreadAttribute(
            attrs.ptr(),
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            Some(handles.as_ptr().cast()),
            size_of_val(&handles),
            None,
            None,
        )
    }
    .context("UpdateProcThreadAttribute")?;

    let exe = std::env::current_exe().context("current_exe")?;
    let dir = exe.parent().context("程序没有上级目录")?;
    let mut cmd: Vec<u16> = format!("\"{}\" {PROBE_ARG}", exe.display()).encode_utf16().chain([0]).collect();
    let mut desktop: Vec<u16> = "winsta0\\default".encode_utf16().chain([0]).collect();
    let si = STARTUPINFOEXW {
        StartupInfo: STARTUPINFOW {
            cb: size_of::<STARTUPINFOEXW>() as u32,
            lpDesktop: PWSTR(desktop.as_mut_ptr()),
            dwFlags: STARTF_USESTDHANDLES,
            hStdOutput: child_out.0,
            ..Default::default()
        },
        lpAttributeList: attrs.ptr(),
    };
    let mut pi = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessAsUserW(
            Some(token.0),
            &HSTRING::from(exe.as_os_str()),
            Some(PWSTR(cmd.as_mut_ptr())),
            None,
            None,
            true,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            Some(env.0),
            &HSTRING::from(dir.as_os_str()),
            &si.StartupInfo,
            &mut pi,
        )
    }
    .context("CreateProcessAsUser")?;
    drop(Owned(pi.hThread));
    Ok((Owned(pi.hProcess), output))
}

/// 等小进程退出，取它写的东西（最多 [`READ_MAX`] 字节）。到时间、被取消就杀掉它。
///
/// 只在进程退出以后取管道里现成的，从不阻塞地读：小进程是用户身份，同一个用户的别的程序能把管道的写端复制走，
/// 等「读到结束」会一直等下去
fn collect(process: &Owned, output: &Owned, until: Instant, cancelled: &dyn Fn() -> bool) -> Result<Vec<u8>> {
    loop {
        if unsafe { WaitForSingleObject(process.0, 100) } == WAIT_OBJECT_0 {
            break;
        }
        let gone = cancelled();
        if gone || Instant::now() >= until {
            unsafe {
                let _ = TerminateProcess(process.0, 1);
            }
            bail!(if gone { "请求已取消" } else { "超时" });
        }
    }
    let mut code = u32::MAX;
    unsafe { GetExitCodeProcess(process.0, &mut code) }.context("GetExitCodeProcess")?;
    // 见 probe_main：两种写法各自的系统错误码
    ensure!(code == 0, "小进程没有读到（错误码 {}、{}）", code >> 16, code & 0xFFFF);
    let mut buf = vec![0u8; READ_MAX];
    let mut got = 0u32;
    // 看一眼就够了，不用真的取走：管道马上就关
    unsafe { PeekNamedPipe(output.0, Some(buf.as_mut_ptr().cast()), buf.len() as u32, Some(&mut got), None, None) }
        .context("PeekNamedPipe")?;
    buf.truncate(got as usize);
    Ok(buf)
}

// ───────────────────────── 小进程 ─────────────────────────

/// 口令文件的两种写法，都直接指着远程桌面的重定向器，不经过挨个问各个网络组件的那一步。第一种是文档里的写法；第二种
/// 带上会话号，是系统自己展开后的样子（按别的重定向器推断的，没有文档），第一种打不开时再试。
///
/// 前提是 `GLOBALROOT` 没有被遮住：它是一个 DOS 设备名，同一个用户的程序能在自己的登录会话里定义同名的，让小进程打开别处。
/// 能这么做的人已经以该用户的身份在那个桌面里运行程序，本来就控制着它，不多给他什么
fn token_paths(redirector: &str, share: &str, file: &str, session: u32) -> [String; 2] {
    let root = format!(r"\\?\GLOBALROOT\Device\{redirector}");
    [format!(r"{root}\{share}\{file}"), format!(r"{root}\;:{session}\{share}\{file}")]
}

fn read_small(path: &str) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(READ_MAX);
    File::open(path)?.take(READ_MAX as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

/// `--handover-probe`。不写日志（用户身份写不了服务的日志目录），原因放在退出码里：高 16 位、低 16 位分别是两种写法的
/// 系统错误码
pub fn probe_main(rest: &[String]) -> i32 {
    if !rest.is_empty() {
        return 2;
    }
    let mut session = 0;
    let _ = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) };
    let share = format!(r"tsclient\{HANDOVER_DRIVE}");
    let mut failed = 0;
    for path in token_paths("RdpDr", &share, HANDOVER_FILE, session) {
        match read_small(&path) {
            Ok(text) => {
                let mut out = std::io::stdout();
                return i32::from(out.write_all(&text).and_then(|()| out.flush()).is_err());
            }
            Err(e) => failed = failed << 16 | e.raw_os_error().unwrap_or(1) & 0xFFFF,
        }
    }
    failed.max(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::io::{IntoRawHandle, OwnedHandle};
    use std::process::{Command, Stdio};

    fn start(program: &str, args: &[&str]) -> (Owned, Owned) {
        let mut c = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).spawn().unwrap();
        let out = OwnedHandle::from(c.stdout.take().unwrap()).into_raw_handle();
        let process = OwnedHandle::from(c).into_raw_handle();
        (Owned(HANDLE(process)), Owned(HANDLE(out)))
    }
    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(20)
    }

    #[test]
    fn collects_a_little_output() {
        let (p, out) = start("cmd", &["/c", "echo hi"]);
        assert_eq!(collect(&p, &out, soon(), &|| false).unwrap(), b"hi\r\n");
        // 写得多的只收上限那么多
        let long = "x".repeat(200);
        let (p, out) = start("cmd", &["/c", &format!("echo {long}")]);
        assert_eq!(collect(&p, &out, soon(), &|| false).unwrap().len(), READ_MAX);
        let (p, out) = start("cmd", &["/c", "echo hi& exit 3"]);
        assert!(collect(&p, &out, soon(), &|| false).is_err(), "失败的不收");
    }

    /// 卡住的小进程：到时间、被取消都会杀掉
    #[test]
    fn a_stuck_child_is_killed() {
        for cancel in [false, true] {
            let (p, out) = start("ping", &["-n", "30", "127.0.0.1"]);
            let began = Instant::now();
            let until = began + if cancel { Duration::from_secs(20) } else { Duration::from_millis(300) };
            let e = collect(&p, &out, until, &|| cancel).unwrap_err();
            assert_eq!(e.to_string(), if cancel { "请求已取消" } else { "超时" });
            assert!(began.elapsed() < Duration::from_secs(5));
            assert_eq!(unsafe { WaitForSingleObject(p.0, 5000) }, WAIT_OBJECT_0);
        }
    }

    /// 只读地枚举一遍本机的会话：接口的用法对、结构读得出来。`--nocapture` 时打印（不含账户）
    #[test]
    fn reads_the_real_session_list() {
        let s = snapshot().unwrap();
        assert!(s.sessions.iter().any(|s| s.id == 0));
        for x in s.sessions.iter().filter(|x| x.state != Some(WTSActive.0) || x.protocol.is_some()) {
            println!(
                "会话 {}：状态 {:?}，协议 {:?}，锁定标志 {:?}，有登录时刻 {}，有连接时刻 {}",
                x.id, x.state, x.protocol, x.flags, x.logon_time > 0, x.connect_time > 0
            );
        }
        // 测试不是系统身份，取不到别人的令牌：必须是「不知道」，不能当成没有人
        let blank = query(s.console, WTSUserName).and_then(|b| b.read::<u16>()) == Some(0);
        println!("屏幕上的会话 {}，用户名为空 {blank}，断定没有人登录 {}", s.console, s.console_user == User::Nobody);
    }

    #[test]
    fn reads_the_user_of_a_token() {
        use windows::Win32::Security::TOKEN_QUERY;
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        let mut t = HANDLE::default();
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut t) }.unwrap();
        let t = Owned(t);
        let sid = token_user(t.0).unwrap().to_string();
        assert!(sid.starts_with("S-1-"));
        let mut mine = 0;
        unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut mine) }.unwrap();
        assert_eq!(token_info(t.0, TokenSessionId).unwrap()[0] as u32, mine);
    }

    #[test]
    fn the_token_file_is_only_reached_through_the_rdp_redirector() {
        let share = format!(r"tsclient\{HANDOVER_DRIVE}");
        assert_eq!(
            token_paths("RdpDr", &share, HANDOVER_FILE, 3),
            [
                r"\\?\GLOBALROOT\Device\RdpDr\tsclient\EverShell\handover.txt",
                r"\\?\GLOBALROOT\Device\RdpDr\;:3\tsclient\EverShell\handover.txt",
            ]
        );
        assert_eq!(probe_main(&["x".into()]), 2);
    }

    /// 「直接写重定向器的设备名」这种写法在 Win32 里走得通：拿文件共享的重定向器读本机的一个系统文件（要管理员）。
    /// 远程桌面的那一个没有连接时应当直接报错
    #[test]
    #[ignore = "要管理员身份和本机的管理共享"]
    fn redirector_paths_work() {
        for p in token_paths("LanmanRedirector", r"localhost\C$\Windows", "win.ini", 0) {
            println!("{p}：{:?}", read_small(&p).map(|b| b.len()));
        }
        for p in token_paths("RdpDr", r"tsclient\EverShell", HANDOVER_FILE, 0) {
            println!("{p}：{:?}", read_small(&p).map(|b| b.len()));
        }
    }
}
