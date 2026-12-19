//! 安装包资源、「获取安装包」、经远程桌面安装的流程。远程桌面换成假的虚拟盘：「运行」窗口里输入命令后，
//! 按场景把启动器（host-setup.ps1）会写的进度一行行交回来

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use super::*;
use crate::stream::host::drive::DriveSink;

// ---------- 资源 ----------

fn temp_dir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("evershell-host-test-{tag}-{}-{}", std::process::id(), new_run_id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn fake_exe() -> Vec<u8> {
    let mut b = b"MZ".to_vec();
    b.extend_from_slice(&[7u8; 1000]);
    b
}

#[test]
fn missing_resources_mean_not_provided() {
    assert_eq!(load(None).err().as_deref(), Some(NOT_PROVIDED));
    let d = temp_dir("missing");
    assert_eq!(load(Some(&d)).err().as_deref(), Some(NOT_PROVIDED));
    assert_eq!(version(Some(&d)), None);
    std::fs::write(d.join(SETUP_FILE), b"").unwrap();
    assert_eq!(load(Some(&d)).err().as_deref(), Some(NOT_PROVIDED), "空文件");
    std::fs::write(d.join(SETUP_FILE), b"not a program").unwrap();
    assert_eq!(load(Some(&d)).err().as_deref(), Some("高性能组件的安装包已损坏"));
    let downloads = temp_dir("dl-missing");
    assert_eq!(save_to(None, &downloads).err().as_deref(), Some(NOT_PROVIDED));
    let _ = std::fs::remove_dir_all(&d);
    let _ = std::fs::remove_dir_all(&downloads);
}

#[test]
fn installer_and_version_are_read() {
    let d = temp_dir("ok");
    std::fs::write(d.join(SETUP_FILE), fake_exe()).unwrap();
    std::fs::write(d.join(VERSION_FILE), "0.2.0\r\n").unwrap();
    let i = load(Some(&d)).unwrap();
    assert_eq!(i.bytes, fake_exe());
    assert_eq!(i.sha256, hex(&Sha256::digest(fake_exe())));
    assert_eq!(i.sha256.len(), 64);
    assert_eq!(version(Some(&d)).as_deref(), Some("0.2.0"));
    std::fs::write(d.join(VERSION_FILE), "0 2\n").unwrap();
    assert_eq!(version(Some(&d)), None, "不像版本号");
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn saving_never_overwrites() {
    let d = temp_dir("save");
    std::fs::write(d.join(SETUP_FILE), fake_exe()).unwrap();
    let downloads = temp_dir("dl");
    std::fs::write(downloads.join(SETUP_FILE), b"mine").unwrap();
    let p = save_to(Some(&d), &downloads).unwrap();
    assert_eq!(p.file_name().unwrap(), "EverShellHostSetup 2.exe");
    assert_eq!(std::fs::read(&p).unwrap(), fake_exe());
    assert_eq!(std::fs::read(downloads.join(SETUP_FILE)).unwrap(), b"mine", "原来的文件不动");
    let p3 = save_to(Some(&d), &downloads).unwrap();
    assert_eq!(p3.file_name().unwrap(), "EverShellHostSetup 3.exe");
    let _ = std::fs::remove_dir_all(&d);
    let _ = std::fs::remove_dir_all(&downloads);
}

#[test]
fn launcher_is_utf8_with_bom_and_names_match() {
    let l = launcher();
    assert!(l.starts_with(&[0xEF, 0xBB, 0xBF]));
    let text = std::str::from_utf8(&l[3..]).unwrap();
    // 启动器读的文件名、写的种类和这里一致
    for name in [SETUP_FILE, JOB_FILE, RUN_FILE, CANCEL_FILE, "progress.txt"] {
        assert!(text.contains(name), "启动器里没有 {name}");
    }
    for kind in ["'hello'", "'confirm'", "'installing'", "'before'", "'after'", "'result'", "'denied'", "'cancelled'", "'error'"] {
        assert!(text.contains(kind), "启动器不写 {kind}");
    }
    for code in ["\"code\":\"hash\"", "\"code\":\"copy\"", "\"code\":\"launch\"", "\"code\":\"timeout\"", "\"code\":\"job\""] {
        assert!(text.contains(code), "启动器不写 {code}");
    }
    assert!(text.contains("'/quiet'") && text.contains("'/uninstall /quiet'"));
    assert!(RUN_COMMAND.ends_with(LAUNCHER_FILE) && RUN_COMMAND.encode_utf16().count() <= 259);
    // 代码行里只有 ASCII（注释除外）：Windows PowerShell 对字符串里的非 ASCII 最容易出错
    for line in text.lines().filter(|l| !l.trim_start().starts_with('#')) {
        assert!(line.is_ascii(), "非注释行有非 ASCII：{line}");
    }
}

#[test]
fn launcher_lines_are_parsed_as_untrusted() {
    let id = "ab12";
    let h = "a".repeat(64);
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"hello"}}"#), id), Some(Line::Hello));
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"before","h":"{h}"}}"#), id), Some(Line::Before(h.clone())));
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"before","h":""}}"#), id), Some(Line::Before(String::new())));
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"result","code":-1}}"#), id), Some(Line::Result(-1)));
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"error","code":"hash"}}"#), id), Some(Line::Error("hash".into())));
    // 别的编号、认不出的、坏的都丢掉
    assert_eq!(parse_line(r#"{"r":"other","t":"hello"}"#, id), None);
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"boom"}}"#), id), None);
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"before","h":"xyz"}}"#), id), None);
    assert_eq!(parse_line(&format!(r#"{{"r":"{id}","t":"result","code":"0"}}"#), id), None);
    assert_eq!(parse_line("垃圾", id), None);
}

// ---------- 经远程桌面 ----------

#[derive(Clone, Copy, PartialEq)]
enum Script {
    /// 装好：hello、confirm、before、installing、after、result 0
    Ok,
    /// 更新但程序文件没变
    Unchanged,
    Denied,
    /// 确认框一直没人点
    NoConfirm,
    /// 启动器根本没跑起来
    Silent,
    Exit(i64),
    HashError,
    /// 先写一行上一次的编号
    Stale,
    /// 会话断开（回调被丢掉）
    Disconnect,
}

#[derive(Default)]
struct DriveState {
    files: HashMap<String, Vec<u8>>,
    sink: Option<Arc<dyn Fn(DriveUpdate) + Send + Sync>>,
    typed: usize,
    parked: usize,
    released: usize,
    /// 虚拟盘被 Windows 拒绝
    reject: bool,
}

#[derive(Clone)]
struct FakeDrive {
    st: Arc<Mutex<DriveState>>,
    script: Script,
}

impl FakeDrive {
    fn new(script: Script) -> Self {
        Self { st: Arc::default(), script }
    }

    fn run_id(&self) -> String {
        String::from_utf8(self.st.lock().unwrap().files[RUN_FILE].clone()).unwrap()
    }
}

impl DriveHost for FakeDrive {
    fn begin(&self, files: Vec<(String, Vec<u8>)>, sink: DriveSink) -> Result<(), String> {
        let sink: Arc<dyn Fn(DriveUpdate) + Send + Sync> = Arc::from(sink);
        let reject = {
            let mut st = self.st.lock().unwrap();
            st.files = files.into_iter().collect();
            st.sink = Some(sink.clone());
            st.reject
        };
        sink(if reject { DriveUpdate::Rejected } else { DriveUpdate::Accepted });
        Ok(())
    }

    fn replace(&self, files: Vec<(String, Vec<u8>)>) -> Result<(), String> {
        self.st.lock().unwrap().files = files.into_iter().collect();
        Ok(())
    }

    fn release(&self) {
        let mut st = self.st.lock().unwrap();
        st.sink = None;
        st.released += 1;
    }

    fn park(&self) {
        let mut st = self.st.lock().unwrap();
        st.files.clear();
        st.sink = None;
        st.parked += 1;
    }

    fn type_run_command(&self, command: &'static str) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        assert_eq!(command, RUN_COMMAND);
        self.st.lock().unwrap().typed += 1;
        let me = self.clone();
        Box::pin(async move {
            tokio::spawn(async move { me.play().await });
            Ok(())
        })
    }
}

impl FakeDrive {
    /// 照场景写进度（每次交全文，同真的虚拟盘）
    async fn play(self) {
        let run = self.run_id();
        let mut lines: Vec<String> = Vec::new();
        let push = |lines: &mut Vec<String>, t: &str| {
            lines.push(format!(r#"{{"r":"{run}","t":{t}}}"#));
            let sink = self.st.lock().unwrap().sink.clone();
            if let Some(s) = sink {
                s(DriveUpdate::Progress { lines: lines.clone() });
            }
        };
        let tick = || tokio::time::sleep(Duration::from_millis(5));
        match self.script {
            Script::Silent => return,
            Script::Disconnect => {
                self.st.lock().unwrap().sink = None;
                return;
            }
            Script::Stale => {
                lines.push(r#"{"r":"0000","t":"result","code":0}"#.into());
            }
            _ => {}
        }
        push(&mut lines, r#""hello""#);
        tick().await;
        if self.script == Script::HashError {
            push(&mut lines, r#""error","code":"hash""#);
            return;
        }
        push(&mut lines, &format!(r#""before","h":"{}""#, "a".repeat(64)));
        push(&mut lines, r#""confirm""#);
        tick().await;
        match self.script {
            Script::Denied => return push(&mut lines, r#""denied""#),
            Script::NoConfirm => return,
            _ => {}
        }
        push(&mut lines, r#""installing""#);
        tick().await;
        let after = if self.script == Script::Unchanged { "a".repeat(64) } else { "b".repeat(64) };
        push(&mut lines, &format!(r#""after","h":"{after}""#));
        let code = if let Script::Exit(c) = self.script { c } else { 0 };
        push(&mut lines, &format!(r#""result","code":{code}"#));
    }
}

fn installer() -> Installer {
    let bytes = fake_exe();
    let sha256 = hex(&Sha256::digest(&bytes));
    Installer { bytes, sha256 }
}

fn fast() -> Timings {
    Timings {
        drive: Duration::from_millis(500),
        hello: Duration::from_millis(500),
        confirm: Duration::from_millis(500),
        install: Duration::from_millis(500),
        ready: Duration::from_millis(300),
        poll: Duration::from_millis(20),
    }
}

struct Outcome {
    result: Result<(), String>,
    steps: Vec<HostStep>,
}

/// 跑一次。`present` 依次回答（用完后一直是最后一个）
async fn run(drive: &FakeDrive, job: HostJob, present: Vec<bool>, cancel: &JobCancel) -> Outcome {
    let steps = Arc::new(Mutex::new(Vec::new()));
    let s2 = steps.clone();
    let on_step = move |s: HostStep| s2.lock().unwrap().push(s);
    let asked = Arc::new(AtomicUsize::new(0));
    let answers = Arc::new(present);
    let present_fn = move || -> Pin<Box<dyn Future<Output = bool> + Send>> {
        let n = asked.fetch_add(1, Ordering::SeqCst);
        let a = answers.get(n).or(answers.last()).copied().unwrap_or(false);
        Box::pin(async move { a })
    };
    let result = run_host_job(drive, job, &installer(), &new_run_id(), &on_step, cancel, &fast(), &present_fn).await;
    let steps = steps.lock().unwrap().clone();
    Outcome { result, steps }
}

#[tokio::test]
async fn install_succeeds_with_three_steps_and_waits_for_the_component() {
    let d = FakeDrive::new(Script::Ok);
    let o = run(&d, HostJob::Install, vec![false, false, true], &JobCancel::new()).await;
    assert_eq!(o.result, Ok(()));
    assert_eq!(o.steps, [HostStep::Launch, HostStep::Confirm, HostStep::Install]);
    let st = d.st.lock().unwrap();
    assert_eq!(st.typed, 1);
    assert_eq!(st.parked, 1, "用完清空");
    assert!(st.files.is_empty());
}

#[tokio::test]
async fn drive_holds_the_installer_job_and_run_id() {
    // 在输入命令之前看盘上的文件
    let d = FakeDrive::new(Script::Silent);
    let i = installer();
    let cancel = JobCancel::new();
    let c2 = cancel.clone();
    let d2 = d.clone();
    let check = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let st = d2.st.lock().unwrap();
        let job = String::from_utf8(st.files[JOB_FILE].clone()).unwrap();
        assert_eq!(job, format!("action=uninstall\nsha256={}\n", installer().sha256));
        assert_eq!(st.files[SETUP_FILE], installer().bytes);
        assert!(st.files[LAUNCHER_FILE].starts_with(&[0xEF, 0xBB, 0xBF]));
        assert!(!st.files.contains_key(CANCEL_FILE));
        drop(st);
        c2.cancel();
    });
    let r = run_host_job(&d, HostJob::Uninstall, &i, "ab12", &|_| {}, &cancel, &fast(), &|| Box::pin(async { false })).await;
    check.await.unwrap();
    assert_eq!(r, Err(text::CANCELLED.into()));
    // 取消：安装包撤掉，留下取消标记，不再收消息
    let st = d.st.lock().unwrap();
    assert!(!st.files.contains_key(SETUP_FILE) && !st.files.contains_key(JOB_FILE));
    assert_eq!(st.files[CANCEL_FILE], b"ab12");
    assert_eq!(st.files[RUN_FILE], b"ab12");
    assert_eq!(st.released, 1);
}

#[tokio::test]
async fn user_account_control_denied() {
    let d = FakeDrive::new(Script::Denied);
    let o = run(&d, HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::DENIED.into()));
    assert_eq!(o.steps, [HostStep::Launch, HostStep::Confirm]);
}

#[tokio::test]
async fn timeouts_say_where_it_stopped_and_leave_a_cancel_mark() {
    let d = FakeDrive::new(Script::NoConfirm);
    let o = run(&d, HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::CONFIRM_TIMEOUT.into()));
    assert!(d.st.lock().unwrap().files.contains_key(CANCEL_FILE), "之后才单击「是」时启动器看到取消标记");

    let d = FakeDrive::new(Script::Silent);
    let o = run(&d, HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::NOT_STARTED.into()));
    assert_eq!(o.steps, [HostStep::Launch]);
}

#[tokio::test]
async fn cancel_while_waiting_for_confirmation() {
    let d = FakeDrive::new(Script::NoConfirm);
    let cancel = JobCancel::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(60)).await;
        c2.cancel();
    });
    let o = run(&d, HostJob::Install, vec![true], &cancel).await;
    assert_eq!(o.result, Err(text::CANCELLED.into()));
    assert!(d.st.lock().unwrap().files.contains_key(CANCEL_FILE));
    // 取消先到：盘都不等
    let cancel = JobCancel::new();
    cancel.cancel();
    let o = run(&FakeDrive::new(Script::Ok), HostJob::Install, vec![true], &cancel).await;
    assert_eq!(o.result, Err(text::CANCELLED.into()));
}

#[tokio::test]
async fn installer_failures() {
    let o = run(&FakeDrive::new(Script::Exit(3)), HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::failed(HostJob::Install, 3)));
    let o = run(&FakeDrive::new(Script::Exit(3)), HostJob::Uninstall, vec![false], &JobCancel::new()).await;
    assert_eq!(o.result, Err("卸载程序未能完成（退出码 3）".into()));
    let o = run(&FakeDrive::new(Script::HashError), HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::HASH.into()));
    // 上一次留下的行不算
    let o = run(&FakeDrive::new(Script::Stale), HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Ok(()));
}

#[tokio::test]
async fn after_the_installer_the_component_must_answer() {
    let o = run(&FakeDrive::new(Script::Ok), HostJob::Install, vec![false], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::NOT_READY.into()));
    // 卸载：等它不再应答
    let o = run(&FakeDrive::new(Script::Ok), HostJob::Uninstall, vec![true, true, false], &JobCancel::new()).await;
    assert_eq!(o.result, Ok(()));
    let o = run(&FakeDrive::new(Script::Ok), HostJob::Uninstall, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::STILL_THERE.into()));
}

#[tokio::test]
async fn update_must_change_the_program() {
    let o = run(&FakeDrive::new(Script::Unchanged), HostJob::Update, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::NOT_UPDATED.into()));
    let o = run(&FakeDrive::new(Script::Ok), HostJob::Update, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Ok(()));
    // 安装（不是更新）不比
    let o = run(&FakeDrive::new(Script::Unchanged), HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Ok(()));
}

#[tokio::test]
async fn drive_problems() {
    let d = FakeDrive::new(Script::Ok);
    d.st.lock().unwrap().reject = true;
    let o = run(&d, HostJob::Install, vec![true], &JobCancel::new()).await;
    assert_eq!(o.result, Err(text::DRIVE_REJECTED.into()));
    assert!(o.steps.is_empty(), "没打开「运行」窗口");
    let o = run(&FakeDrive::new(Script::Disconnect), HostJob::Install, vec![true], &JobCancel::new()).await;
    assert!(matches!(o.result, Err(ref e) if e == text::DISCONNECTED || e == text::NOT_STARTED), "{:?}", o.result);
    // 安装包超过虚拟盘的上限
    let big = Installer { bytes: vec![0; FILE_MAX + 1], sha256: String::new() };
    let r = run_host_job(&FakeDrive::new(Script::Ok), HostJob::Install, &big, "ab", &|_| {}, &JobCancel::new(), &fast(), &|| Box::pin(async { true })).await;
    assert_eq!(r, Err(text::TOO_LARGE.into()));
}

#[test]
fn steps_and_jobs_match_the_ui_contract() {
    let types = include_str!("../../../../../../../packages/ui/src/types.ts");
    for (s, name) in [(HostStep::Launch, "launch"), (HostStep::Confirm, "confirm"), (HostStep::Install, "install")] {
        assert_eq!(serde_json::to_value(s).unwrap(), name);
    }
    assert!(types.contains("export type StreamHostStep = 'launch' | 'confirm' | 'install';"), "types.ts 的 StreamHostStep 变了");
    assert!(types.contains("export type StreamHostJob = 'install' | 'update' | 'uninstall';"), "types.ts 的 StreamHostJob 变了");
    for (name, job) in [("install", HostJob::Install), ("update", HostJob::Update), ("uninstall", HostJob::Uninstall)] {
        assert_eq!(serde_json::from_value::<HostJob>(serde_json::json!(name)).unwrap(), job);
    }
    let via: HostVia = serde_json::from_value(serde_json::json!({ "kind": "rdp", "ref": "r1" })).unwrap();
    assert!(matches!(via, HostVia::Rdp { id } if id == "r1"));
    let backend = include_str!("../../../../../src/tauri-backend.ts");
    for cmd in ["'stream_host_job'", "'stream_host_job_cancel'", "'stream_save_installer'", "'stream_host_version'"] {
        assert!(backend.contains(cmd), "tauri-backend.ts 没有调 {cmd}");
    }
    for arg in ["jobId", "onStep"] {
        assert!(backend.contains(arg), "tauri-backend.ts 没有传 {arg}");
    }
}
