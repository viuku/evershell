//! 虚拟盘：设备重定向通道（RDPDR，MS-RDPEFS）里的一个文件系统设备，在 Windows 上显示为 `\\tsclient\EverShell`。
//!
//! 用途只有一个：经远程桌面安装高性能组件（docs/specs/high-performance-v2.md「桌面端接上的能力」）。EverShell 把启动器和
//! 安装包放进来，在远程桌面里运行启动器；启动器把进度写回同一个盘里的进度文件，EverShell 读到后显示。
//!
//! 盘的内容**全在内存里，不映射本机的任何目录或文件**：
//! - 宿主放进来的几个只读文件（[`DriveFiles`]，名字、内容由调用方给）；
//! - 一个可写的进度文件 [`PROGRESS_FILE`]，最大 [`PROGRESS_MAX`]，写超了拒绝；
//! - 其余的创建、改名、删除、写入一律拒绝。
//!
//! 服务器发来的一切（路径、偏移、长度、文件号、信息类型）都是不可信输入：路径只按白名单整名匹配，不做任何“猜”；
//! 读一次最多给 [`READ_MAX`]；同时打开的文件最多 [`OPEN_MAX`] 个；整条消息最大 [`MESSAGE_MAX`]（在拼包之前就拦下）。
//!
//! 通道一直挂着，但**默认不公布任何设备**：宿主发 `Command::DriveShare` 才公布，`Command::DriveUnshare` 撤掉
//! （会话中途公布用 Client Device List Announce，MS-RDPEFS 3.2.5.2.1；撤掉用 Client Drive Device List Remove，3.2.5.2.2）。
//! 协议细节和 Windows 端的影响见 docs/handbook/pitfalls.md「远程桌面的虚拟盘」。

use std::collections::BTreeMap;
use std::fmt;

use ironrdp_pdu::gcc::ChannelName;
use ironrdp_pdu::{PduResult, impl_as_any};
use ironrdp_rdpdr::pdu::RdpdrPdu;
use ironrdp_rdpdr::pdu::efs::{
    AnyIoCtlCode, Boolean, Characteristics, ClientDriveLockControlResponse, ClientDriveQueryDirectoryResponse,
    ClientDriveQueryInformationResponse, ClientDriveQuerySecurityResponse, ClientDriveQueryVolumeInformationResponse,
    ClientDriveSetInformationResponse, ClientDriveSetSecurityResponse, CreateDisposition, CreateOptions, DesiredAccess,
    DeviceCloseResponse, DeviceControlRequest, DeviceControlResponse, DeviceCreateRequest, DeviceCreateResponse,
    DeviceFlushBuffersResponse, DeviceIoRequest, DeviceIoResponse, DeviceReadResponse, DeviceWriteResponse,
    FileAttributeTagInformation, FileAttributes, FileBasicInformation, FileBothDirectoryInformation,
    FileDirectoryInformation, FileFsAttributeInformation, FileFsDeviceInformation, FileFsFullSizeInformation,
    FileFsSizeInformation, FileFsVolumeInformation, FileFullDirectoryInformation, FileInformationClass,
    FileInformationClassLevel, FileNamesInformation, FileStandardInformation, FileSystemAttributes,
    FileSystemInformationClass, FileSystemInformationClassLevel, Information, NtStatus, ServerDeviceAnnounceResponse,
    ServerDriveIoRequest,
};
use ironrdp_rdpdr::pdu::esc::{ScardCall, ScardIoCtlCode};
use ironrdp_rdpdr::{Rdpdr, RdpdrBackend};
use ironrdp_svc::{CompressionCondition, SvcClientProcessor, SvcMessage, SvcProcessor};

use crate::untrusted;

/// 盘名，Windows 上是 `\\tsclient\EverShell`
pub const DRIVE_NAME: &str = "EverShell";
/// 唯一可写的文件，安装脚本往这里写进度
pub const PROGRESS_FILE: &str = "progress.txt";
/// 进度文件最大字节数，写到这之外的一律拒绝（STATUS_DISK_FULL）
pub const PROGRESS_MAX: usize = 64 * 1024;
/// 宿主最多放几个只读文件
pub const FILES_MAX: usize = 8;
/// 单个只读文件最大字节数
pub const FILE_MAX: usize = 8 * 1024 * 1024;
/// 只读文件合计最大字节数
pub const FILES_TOTAL_MAX: usize = 16 * 1024 * 1024;
/// 文件名最长多少个字符
pub const NAME_MAX: usize = 64;
/// 同时打开的文件（含盘的根目录）最多几个，再开报 STATUS_TOO_MANY_OPENED_FILES
pub const OPEN_MAX: usize = 32;
/// 一次读最多给这么多字节；服务器要得更多时少给（协议允许），由它接着读
pub const READ_MAX: u32 = 1024 * 1024;
/// 这条通道上一条消息（拼包后）的上限。Windows 写一次一般不超过 64 KB；超了在拼包前就拒绝，不按对方声明的长度攒内存
pub const MESSAGE_MAX: usize = 4 * 1024 * 1024;
/// 交给界面的进度最多留多少行（留最后的），每行最多多少个字符
pub const PROGRESS_LINES_MAX: usize = 200;
pub const PROGRESS_LINE_CHARS: usize = 300;

/// 第一次公布用的设备号。同一时间只公布一个设备；每次重新公布换一个新号（见 [`DriveChannel::share`]）
const DEVICE_ID: u32 = 1;

/// 文件时间（FILETIME，1601 年起的 100 纳秒数）一律报 2026-01-01 00:00 UTC。内核里不取当前时间（浏览器里 std 的时钟会 panic）
const FILE_TIME: i64 = (1_767_225_600 + 11_644_473_600) * 10_000_000;

// 不在 ironrdp-rdpdr 常量表里的几个 NTSTATUS（MS-ERREF 2.3.1）
const STATUS_OBJECT_NAME_NOT_FOUND: u32 = 0xC000_0034;
const STATUS_TOO_MANY_OPENED_FILES: u32 = 0xC000_011F;
const STATUS_NO_SUCH_DEVICE: u32 = 0xC000_000E;

/// FILE_DEVICE_DISK（MS-FSCC 2.5.10）
const FILE_DEVICE_DISK: u32 = 0x0000_0007;

/// 宿主要放进盘里的只读文件。只能经 [`DriveFiles::new`] 造，名字和大小都已校验
#[derive(Clone, PartialEq, Eq)]
pub struct DriveFiles(Vec<(String, Vec<u8>)>);

/// 手写 Debug：只写文件名和大小，不写内容
impl fmt::Debug for DriveFiles {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list().entries(self.0.iter().map(|(name, data)| format!("{name}（{} 字节）", data.len()))).finish()
    }
}

/// 宿主给的文件不合要求
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DriveError {
    #[error("文件过多：最多 {FILES_MAX} 个")]
    TooManyFiles,
    #[error("文件名不合法：{0}")]
    BadName(String),
    #[error("文件名重复：{0}")]
    DuplicateName(String),
    #[error("文件过大：{0}")]
    TooLarge(String),
}

impl DriveFiles {
    /// 校验文件名（只允许英文字母、数字和 `-_.`，1～64 个字符，不能以点开头或结尾，不能是 Windows 的保留设备名，
    /// 不能和进度文件同名，不区分大小写不能重名）和大小
    pub fn new(files: Vec<(String, Vec<u8>)>) -> Result<Self, DriveError> {
        if files.len() > FILES_MAX {
            return Err(DriveError::TooManyFiles);
        }
        let mut total = 0usize;
        for (i, (name, data)) in files.iter().enumerate() {
            if !valid_name(name) || name.eq_ignore_ascii_case(PROGRESS_FILE) {
                return Err(DriveError::BadName(untrusted(name, NAME_MAX)));
            }
            if files[..i].iter().any(|(other, _)| other.eq_ignore_ascii_case(name)) {
                return Err(DriveError::DuplicateName(name.clone()));
            }
            total = total.saturating_add(data.len());
            if data.len() > FILE_MAX || total > FILES_TOTAL_MAX {
                return Err(DriveError::TooLarge(name.clone()));
            }
        }
        Ok(Self(files))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// 宿主给的文件名：只允许 ASCII 字母、数字和 `-_.`，不以点开头或结尾，不是 CON、NUL、COM1 这类保留名
fn valid_name(name: &str) -> bool {
    const RESERVED: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];
    if name.is_empty() || name.len() > NAME_MAX || name.starts_with('.') || name.ends_with('.') {
        return false;
    }
    if !name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or_default().to_ascii_uppercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix).is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
    };
    !(RESERVED.contains(&stem.as_str()) || numbered("COM") || numbered("LPT"))
}

/// 虚拟盘报给宿主的事
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriveEvent {
    /// Windows 接受了公布的盘，`\\tsclient\EverShell` 可以用了
    Accepted,
    /// Windows 拒绝了（多半是组策略或远程桌面设置里关掉了驱动器重定向），盘已撤掉
    Rejected,
    /// 这次连接没有开虚拟盘通道，无法公布
    Unavailable,
    /// 进度文件变了：当前全文，原始字节、不可信、最多 [`PROGRESS_MAX`]。用 [`progress_lines`] 转成能显示的文字
    Progress(Vec<u8>),
}

/// 进度文件的内容换成能显示的几行：认 UTF-16（带 BOM，PowerShell 5 的 Out-File 默认这样写）和 UTF-8（可带 BOM），
/// 其余按 UTF-8 解、解不了的字节换成 �；每行走 [`untrusted`]（控制字符转义、限长），只留最后 [`PROGRESS_LINES_MAX`] 行
pub fn progress_lines(bytes: &[u8]) -> Vec<String> {
    let text = if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units = rest.as_chunks::<2>().0.iter().map(|b| u16::from_le_bytes(*b));
        char::decode_utf16(units).map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)).collect()
    } else {
        String::from_utf8_lossy(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)).into_owned()
    };
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let skip = lines.len().saturating_sub(PROGRESS_LINES_MAX);
    lines[skip..].iter().map(|l| untrusted(l.trim_end_matches('\r'), PROGRESS_LINE_CHARS)).collect()
}

// ---------- 通道 ----------

/// 设备重定向通道。包一层 IronRDP 的 [`Rdpdr`]：
/// - 限制一条消息的大小（[`MESSAGE_MAX`]），ironrdp-svc 在拼包前就按它拒绝；
/// - 这条通道出错不连累整个会话：IronRDP 的通道返回错误时会话就以协议错误结束，这里吞掉错误、这条消息不回复
///   （虚拟盘不能用了，远程桌面照常）
#[derive(Debug)]
pub(crate) struct DriveChannel {
    inner: Rdpdr,
    /// 现在公布着的设备号；没公布时是 None
    device: Option<u32>,
    /// 下一次公布用的设备号
    next_device: u32,
}

impl_as_any!(DriveChannel);

impl DriveChannel {
    /// `computer_name` 是告诉服务器的本机名，资源管理器里显示成“`EverShell` 位于 `<本机名>`”。
    /// 连接时就报“支持驱动器”这项能力，但不带任何设备
    pub fn new(computer_name: String) -> Self {
        Self { inner: Rdpdr::new(Box::new(MemDrive::default()), computer_name).with_drives(None), device: None, next_device: DEVICE_ID }
    }

    fn backend(&mut self) -> Option<&mut MemDrive> {
        self.inner.downcast_backend_mut::<MemDrive>()
    }

    /// 放文件并公布。已经公布着的只就地换内容，不重新公布；Windows 已经接受过的，马上再报一次 [`DriveEvent::Accepted`]。
    ///
    /// **同一次连接里公布过就一直留着，用完只清空（[`Self::park`]），不撤掉**：真机上（Windows 11，2026-12-18）撤掉以后再公布，
    /// 同一个设备号 Windows 不回复；换一个号它回「成功」，但 `\\tsclient\EverShell` 仍然指着撤掉的那个，访问它的程序卡死、
    /// 连结束都结束不了，要等远程桌面断开。连接断开时设备自然没有了
    pub fn share(&mut self, files: DriveFiles) -> Vec<SvcMessage> {
        if let Some(backend) = self.backend() {
            backend.set_files(files);
        }
        // 设备已经在了（含正在等服务器回复的）IronRDP 不会重复公布；还没登录完时它先记着，登录后再公布
        if self.device.is_some() {
            if let Some(backend) = self.backend()
                && backend.accepted
            {
                backend.events.push(DriveEvent::Accepted);
            }
            return Vec::new();
        }
        let id = self.next_device;
        self.next_device = self.next_device.checked_add(1).unwrap_or(DEVICE_ID);
        self.device = Some(id);
        if let Some(backend) = self.backend() {
            backend.device = id;
        }
        match self.inner.add_dynamic_drive(id, DRIVE_NAME.into()) {
            Ok(messages) => {
                log::debug!("虚拟盘：请求公布，这次发出 {} 条消息（0 条表示等登录完成后再发，或已经公布着）", messages.len());
                messages
            }
            Err(e) => {
                log::warn!("虚拟盘：无法公布：{e}");
                self.device = None;
                if let Some(backend) = self.backend() {
                    backend.clear();
                    backend.events.push(DriveEvent::Rejected);
                }
                Vec::new()
            }
        }
    }

    /// 用完了：文件和进度立即清空，设备留着（空盘，里面只有一个空的进度文件）。没公布过时什么都不做
    pub fn park(&mut self) {
        if let Some(backend) = self.backend() {
            backend.park();
        }
    }

    /// 撤掉（连接里一般不用，见 [`Self::share`]；被拒绝、出错时清理用）：文件立即清空、打开着的作废，再告诉服务器设备没了（公布还没得到回复的，IronRDP 等回复后再撤）
    pub fn unshare(&mut self) -> Vec<SvcMessage> {
        if let Some(backend) = self.backend() {
            backend.clear();
        }
        // 没公布过时 IronRDP 报错，不用管
        let Some(id) = self.device.take() else { return Vec::new() };
        match self.inner.remove_drive(id) {
            Ok(messages) => {
                log::debug!("虚拟盘：撤掉，发出 {} 条消息", messages.len());
                messages
            }
            Err(e) => {
                log::debug!("虚拟盘：撤掉时出错（{e}）");
                Vec::new()
            }
        }
    }

    /// 取走要报给宿主的事；进度文件变过时附上全文
    pub fn take_events(&mut self) -> Vec<DriveEvent> {
        let events = self.backend().map(MemDrive::take_events).unwrap_or_default();
        // 被拒绝的设备不算公布着：从 IronRDP 的名单里拿掉，下次公布用新的号
        if events.contains(&DriveEvent::Rejected)
            && let Some(id) = self.device.take()
        {
            let _ = self.inner.remove_drive(id);
        }
        events
    }
}

impl SvcProcessor for DriveChannel {
    fn channel_name(&self) -> ChannelName {
        Rdpdr::NAME
    }

    fn compression_condition(&self) -> CompressionCondition {
        self.inner.compression_condition()
    }

    fn max_message_size(&self) -> Option<usize> {
        Some(MESSAGE_MAX)
    }

    fn start(&mut self) -> PduResult<Vec<SvcMessage>> {
        Ok(self.inner.start().unwrap_or_else(|e| {
            log::warn!("虚拟盘：通道启动出错：{e}");
            Vec::new()
        }))
    }

    fn process(&mut self, payload: &[u8]) -> PduResult<Vec<SvcMessage>> {
        // 出错只记下、不回复：这条通道坏了不连累远程桌面。只记错误本身和长度，不记内容
        Ok(self.inner.process(payload).unwrap_or_else(|e| {
            log::warn!("虚拟盘：处理服务器发来的 {} 字节消息时出错：{e}", payload.len());
            Vec::new()
        }))
    }
}

impl SvcClientProcessor for DriveChannel {}

// ---------- 内存里的盘 ----------

/// 盘上的东西：根目录、第几个只读文件、进度文件
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Node {
    Root,
    File(usize),
    Progress,
}

/// 打开着的一个文件
#[derive(Debug)]
struct Handle {
    node: Node,
    /// 打开时要了写权限（只有进度文件给）
    write: bool,
    /// 列目录：这次要列的条目和列到第几个
    scan: Option<(Vec<Node>, usize)>,
}

/// 路径解析结果
#[derive(Debug, PartialEq, Eq)]
enum Path<'a> {
    Root,
    /// 根目录下的一个名字（已去掉开头的 `\`，还没和白名单比）
    Name(&'a str),
    Invalid,
}

/// 服务器给的路径（相对盘的根，形如 `\install.ps1`）。只认根目录和根目录下的一层；
/// 带子目录、`..`、盘符、UNC、交换数据流（`name:stream`）、通配符、控制字符、结尾的点或空格的一律不合法。
/// 结尾的点和空格 Windows 自己会去掉再比较，这里不跟着“规范化”，直接当不合法：白名单里的名字都不以它们结尾
fn parse_path(path: &str) -> Path<'_> {
    if path.is_empty() || path == "\\" {
        return Path::Root;
    }
    let Some(name) = path.strip_prefix('\\') else { return Path::Invalid };
    let bad_char = |c: char| c.is_control() || matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
    if name.is_empty()
        || name.chars().count() > 255
        || name.chars().any(bad_char)
        || name.ends_with('.')
        || name.ends_with(' ')
    {
        return Path::Invalid;
    }
    Path::Name(name)
}

/// 虚拟盘的后端：IronRDP 解好的请求交到这里，回什么全在内存里算
#[derive(Debug, Default)]
pub(crate) struct MemDrive {
    files: Vec<(String, Vec<u8>)>,
    progress: Vec<u8>,
    /// 宿主要公布（文件在）。撤掉后服务器再来的请求一律拒绝
    shared: bool,
    handles: BTreeMap<u32, Handle>,
    last_id: u32,
    progress_changed: bool,
    events: Vec<DriveEvent>,
    /// 现在公布着的设备号，只认它的答复
    device: u32,
    /// Windows 接受了这个设备
    accepted: bool,
}

impl_as_any!(MemDrive);

impl MemDrive {
    /// 放文件。还没公布时从头来；**已经公布着时就地更新**：同名的换内容，名单里没有的清空并留一个空位，新的排在后面。
    /// 打开着的文件号一个都不动、进度留着：Windows 正开着进度文件写的时候（脚本刚报到，宿主随即撤掉任务文件）
    /// 把它的文件号作废，它之后的请求全部失败，脚本就卡死了（2026-12-18 真机）。
    /// 文件号是按位置找文件的，所以位置不能变；空位的名字是空的，谁也匹配不上，内容读出来是空的
    fn set_files(&mut self, files: DriveFiles) {
        if !self.shared {
            self.files = files.0;
            self.progress.clear();
            self.progress_changed = false;
            self.handles.clear();
            self.shared = true;
            return;
        }
        let mut incoming = files.0;
        for (name, data) in &mut self.files {
            match incoming.iter().position(|(n, _)| n.eq_ignore_ascii_case(name)) {
                Some(i) => *data = incoming.remove(i).1,
                None => {
                    name.clear();
                    data.fill(0);
                    data.clear();
                }
            }
        }
        self.files.extend(incoming);
    }

    /// 用完清空，设备留着：文件内容抹掉，进度清空。没有打开着的文件时把空位也收掉
    fn park(&mut self) {
        if !self.shared {
            return;
        }
        for (name, data) in &mut self.files {
            name.clear();
            data.fill(0);
            data.clear();
        }
        if self.handles.is_empty() {
            self.files.clear();
        }
        self.progress.clear();
        self.progress_changed = false;
    }

    fn clear(&mut self) {
        self.accepted = false;
        self.files.clear();
        self.progress.clear();
        self.handles.clear();
        self.shared = false;
        self.progress_changed = false;
    }

    fn take_events(&mut self) -> Vec<DriveEvent> {
        let mut events = std::mem::take(&mut self.events);
        if std::mem::take(&mut self.progress_changed) {
            events.push(DriveEvent::Progress(self.progress.clone()));
        }
        events
    }

    /// 名字和白名单比（不区分 ASCII 大小写；白名单只有 ASCII 名字，带非 ASCII 字符的不会匹配上）
    fn lookup(&self, name: &str) -> Option<Node> {
        if name.eq_ignore_ascii_case(PROGRESS_FILE) {
            return Some(Node::Progress);
        }
        self.files.iter().position(|(n, _)| n.eq_ignore_ascii_case(name)).map(Node::File)
    }

    fn data(&self, node: Node) -> &[u8] {
        match node {
            Node::Root => &[],
            Node::File(i) => self.files.get(i).map_or(&[][..], |(_, d)| d.as_slice()),
            Node::Progress => &self.progress,
        }
    }

    fn name(&self, node: Node) -> &str {
        match node {
            Node::Root => "",
            Node::File(i) => self.files.get(i).map_or("", |(n, _)| n.as_str()),
            Node::Progress => PROGRESS_FILE,
        }
    }

    fn attributes(node: Node) -> FileAttributes {
        match node {
            Node::Root => FileAttributes::FILE_ATTRIBUTE_DIRECTORY,
            Node::File(_) => FileAttributes::FILE_ATTRIBUTE_READONLY | FileAttributes::FILE_ATTRIBUTE_ARCHIVE,
            Node::Progress => FileAttributes::FILE_ATTRIBUTE_ARCHIVE,
        }
    }

    fn size(&self, node: Node) -> i64 {
        i64::try_from(self.data(node).len()).unwrap_or(i64::MAX)
    }

    /// 根目录下的全部条目：只读文件在前，进度文件最后
    fn entries(&self) -> Vec<Node> {
        (0..self.files.len()).filter(|&i| !self.files[i].0.is_empty()).map(Node::File).chain([Node::Progress]).collect()
    }

    /// 分一个没在用的文件号（不用 0）
    fn allocate(&mut self) -> Option<u32> {
        if self.handles.len() >= OPEN_MAX {
            return None;
        }
        loop {
            self.last_id = self.last_id.wrapping_add(1);
            if self.last_id != 0 && !self.handles.contains_key(&self.last_id) {
                return Some(self.last_id);
            }
        }
    }

    fn create(&mut self, req: DeviceCreateRequest) -> SvcMessage {
        let (status, file_id, information) = match self.open(&req) {
            Ok((file_id, information)) => (NtStatus::SUCCESS, file_id, information),
            Err(status) => (status, 0, Information::empty()),
        };
        SvcMessage::from(RdpdrPdu::DeviceCreateResponse(DeviceCreateResponse {
            device_io_reply: DeviceIoResponse::new(req.device_io_request, status),
            file_id,
            information,
        }))
    }

    fn open(&mut self, req: &DeviceCreateRequest) -> Result<(u32, Information), NtStatus> {
        if !self.shared {
            return Err(NtStatus::from(STATUS_NO_SUCH_DEVICE));
        }
        let access = &req.desired_access;
        let options = &req.create_options;
        let disposition = req.create_disposition;
        // 任何文件都不给删除、改权限、改所有者
        let never = DesiredAccess::DELETE
            | DesiredAccess::WRITE_DAC
            | DesiredAccess::WRITE_OWNER
            | DesiredAccess::FILE_DELETE_CHILD
            | DesiredAccess::ACCESS_SYSTEM_SECURITY
            | DesiredAccess::GENERIC_ALL;
        if access.intersects(never) || options.contains(CreateOptions::FILE_DELETE_ON_CLOSE) {
            return Err(NtStatus::ACCESS_DENIED);
        }
        let write = access.intersects(
            DesiredAccess::FILE_WRITE_DATA_OR_FILE_ADD_FILE
                | DesiredAccess::FILE_APPEND_DATA_OR_FILE_ADD_SUBDIRECTORY
                | DesiredAccess::FILE_WRITE_EA
                | DesiredAccess::FILE_WRITE_ATTRIBUTES
                | DesiredAccess::GENERIC_WRITE,
        );
        let creates = matches!(
            disposition,
            CreateDisposition::FILE_SUPERSEDE | CreateDisposition::FILE_CREATE | CreateDisposition::FILE_OPEN_IF | CreateDisposition::FILE_OVERWRITE_IF
        );
        if !creates && !matches!(disposition, CreateDisposition::FILE_OPEN | CreateDisposition::FILE_OVERWRITE) {
            return Err(NtStatus::INVALID_PARAMETER);
        }
        let node = match parse_path(&req.path) {
            Path::Root => Node::Root,
            Path::Invalid => return Err(NtStatus::OBJECT_NAME_INVALID),
            Path::Name(name) => match self.lookup(name) {
                Some(node) => node,
                // 不存在的：要新建的拒绝，只是打开的报找不到
                None if creates => return Err(NtStatus::ACCESS_DENIED),
                None => return Err(NtStatus::from(STATUS_OBJECT_NAME_NOT_FOUND)),
            },
        };
        let information = match node {
            Node::Root => {
                if options.contains(CreateOptions::FILE_NON_DIRECTORY_FILE) {
                    return Err(NtStatus::FILE_IS_A_DIRECTORY);
                }
                if write || !matches!(disposition, CreateDisposition::FILE_OPEN | CreateDisposition::FILE_OPEN_IF) {
                    return Err(NtStatus::ACCESS_DENIED);
                }
                Information::FILE_OPENED
            }
            Node::File(_) | Node::Progress if options.contains(CreateOptions::FILE_DIRECTORY_FILE) => {
                return Err(NtStatus::NOT_A_DIRECTORY);
            }
            _ if disposition == CreateDisposition::FILE_CREATE => return Err(NtStatus::OBJECT_NAME_COLLISION),
            Node::File(_) => {
                if write || !matches!(disposition, CreateDisposition::FILE_OPEN | CreateDisposition::FILE_OPEN_IF) {
                    return Err(NtStatus::ACCESS_DENIED);
                }
                Information::FILE_OPENED
            }
            Node::Progress => match disposition {
                CreateDisposition::FILE_OPEN | CreateDisposition::FILE_OPEN_IF => Information::FILE_OPENED,
                // 覆盖要有写权限
                _ if !write => return Err(NtStatus::ACCESS_DENIED),
                CreateDisposition::FILE_SUPERSEDE => Information::FILE_SUPERSEDED,
                _ => Information::FILE_OVERWRITTEN,
            },
        };
        let file_id = self.allocate().ok_or(NtStatus::from(STATUS_TOO_MANY_OPENED_FILES))?;
        if node == Node::Progress && information != Information::FILE_OPENED {
            self.progress.clear();
            self.progress_changed = true;
        }
        self.handles.insert(file_id, Handle { node, write: write && node == Node::Progress, scan: None });
        Ok((file_id, information))
    }

    fn read(&self, io: DeviceIoRequest, length: u32, offset: u64) -> SvcMessage {
        let (status, read_data) = match self.handles.get(&io.file_id) {
            None => (NtStatus::INVALID_HANDLE, Vec::new()),
            Some(Handle { node: Node::Root, .. }) => (NtStatus::FILE_IS_A_DIRECTORY, Vec::new()),
            Some(handle) => {
                let data = self.data(handle.node);
                // 偏移在文件末尾或之外：读到 0 字节（和 FreeRDP 一样回成功）
                let start = usize::try_from(offset).ok().filter(|s| *s < data.len()).unwrap_or(data.len());
                let want = usize::try_from(length.min(READ_MAX)).unwrap_or(0);
                let end = start.saturating_add(want).min(data.len());
                (NtStatus::SUCCESS, data[start..end].to_vec())
            }
        };
        SvcMessage::from(RdpdrPdu::DeviceReadResponse(DeviceReadResponse {
            device_io_reply: DeviceIoResponse::new(io, status),
            read_data,
        }))
    }

    fn write(&mut self, io: DeviceIoRequest, offset: u64, data: &[u8]) -> SvcMessage {
        let status = match self.handles.get(&io.file_id) {
            None => Err(NtStatus::INVALID_HANDLE),
            Some(Handle { node: Node::Progress, write: true, .. }) => self.write_progress(offset, data),
            Some(_) => Err(NtStatus::ACCESS_DENIED),
        };
        let (status, length) = match status {
            Ok(()) => (NtStatus::SUCCESS, u32::try_from(data.len()).unwrap_or(0)),
            Err(status) => (status, 0),
        };
        SvcMessage::from(RdpdrPdu::DeviceWriteResponse(DeviceWriteResponse {
            device_io_reply: DeviceIoResponse::new(io, status),
            length,
        }))
    }

    /// 写进度文件。偏移全 1 表示追加（MS-RDPEFS 2.2.1.4.4，客户端报的版本是 13）；写过 [`PROGRESS_MAX`] 的整次拒绝。
    /// 偏移在末尾之后时中间补 0
    fn write_progress(&mut self, offset: u64, data: &[u8]) -> Result<(), NtStatus> {
        let start = if offset == u64::MAX { self.progress.len() } else { usize::try_from(offset).map_err(|_| NtStatus::DISK_FULL)? };
        let end = start.checked_add(data.len()).filter(|end| *end <= PROGRESS_MAX).ok_or(NtStatus::DISK_FULL)?;
        if data.is_empty() {
            return Ok(());
        }
        if self.progress.len() < end {
            self.progress.resize(end, 0);
        }
        self.progress[start..end].copy_from_slice(data);
        self.progress_changed = true;
        Ok(())
    }

    fn query_information(&self, io: DeviceIoRequest, class: &FileInformationClassLevel) -> SvcMessage {
        let result = match self.handles.get(&io.file_id) {
            None => Err(NtStatus::INVALID_HANDLE),
            Some(handle) => {
                let node = handle.node;
                let attributes = Self::attributes(node);
                let size = self.size(node);
                match *class {
                    FileInformationClassLevel::FILE_BASIC_INFORMATION => Ok(FileInformationClass::Basic(FileBasicInformation {
                        creation_time: FILE_TIME,
                        last_access_time: FILE_TIME,
                        last_write_time: FILE_TIME,
                        change_time: FILE_TIME,
                        file_attributes: attributes,
                    })),
                    FileInformationClassLevel::FILE_STANDARD_INFORMATION => {
                        Ok(FileInformationClass::Standard(FileStandardInformation {
                            allocation_size: size,
                            end_of_file: size,
                            number_of_links: 1,
                            delete_pending: Boolean::False,
                            directory: if node == Node::Root { Boolean::True } else { Boolean::False },
                        }))
                    }
                    FileInformationClassLevel::FILE_ATTRIBUTE_TAG_INFORMATION => {
                        Ok(FileInformationClass::AttributeTag(FileAttributeTagInformation {
                            file_attributes: attributes,
                            reparse_tag: 0,
                        }))
                    }
                    _ => Err(NtStatus::NOT_SUPPORTED),
                }
            }
        };
        let (status, buffer) = match result {
            Ok(info) => (NtStatus::SUCCESS, Some(info)),
            Err(status) => (status, None),
        };
        SvcMessage::from(RdpdrPdu::ClientDriveQueryInformationResponse(ClientDriveQueryInformationResponse {
            device_io_response: DeviceIoResponse::new(io, status),
            buffer,
        }))
    }

    fn query_volume(&self, io: DeviceIoRequest, class: &FileSystemInformationClassLevel) -> SvcMessage {
        // 报成 FAT32：不支持交换数据流和权限，Windows 就不会来问这些。空间报 64 KB、剩 64 KB（进度文件的上限）
        const SECTOR: u32 = 512;
        const UNITS: i64 = (PROGRESS_MAX / 512) as i64;
        let info = if !self.handles.contains_key(&io.file_id) {
            Err(NtStatus::INVALID_HANDLE)
        } else {
            match *class {
                FileSystemInformationClassLevel::FILE_FS_VOLUME_INFORMATION => Ok(FileSystemInformationClass::from(
                    FileFsVolumeInformation {
                        volume_creation_time: FILE_TIME,
                        volume_serial_number: 0x4553_4844,
                        supports_objects: Boolean::False,
                        volume_label: DRIVE_NAME.into(),
                    },
                )),
                FileSystemInformationClassLevel::FILE_FS_SIZE_INFORMATION => {
                    Ok(FileSystemInformationClass::from(FileFsSizeInformation {
                        total_alloc_units: UNITS,
                        available_alloc_units: UNITS,
                        sectors_per_alloc_unit: 1,
                        bytes_per_sector: SECTOR,
                    }))
                }
                FileSystemInformationClassLevel::FILE_FS_FULL_SIZE_INFORMATION => {
                    Ok(FileSystemInformationClass::from(FileFsFullSizeInformation {
                        total_alloc_units: UNITS,
                        caller_available_alloc_units: UNITS,
                        actual_available_alloc_units: UNITS,
                        sectors_per_alloc_unit: 1,
                        bytes_per_sector: SECTOR,
                    }))
                }
                FileSystemInformationClassLevel::FILE_FS_ATTRIBUTE_INFORMATION => {
                    Ok(FileSystemInformationClass::from(FileFsAttributeInformation {
                        file_system_attributes: FileSystemAttributes::FILE_CASE_PRESERVED_NAMES
                            | FileSystemAttributes::FILE_UNICODE_ON_DISK,
                        max_component_name_len: 255,
                        file_system_name: "FAT32".into(),
                    }))
                }
                FileSystemInformationClassLevel::FILE_FS_DEVICE_INFORMATION => {
                    Ok(FileSystemInformationClass::from(FileFsDeviceInformation {
                        device_type: FILE_DEVICE_DISK,
                        characteristics: Characteristics::FILE_REMOTE_DEVICE,
                    }))
                }
                _ => Err(NtStatus::NOT_SUPPORTED),
            }
        };
        let (status, buffer) = match info {
            Ok(info) => (NtStatus::SUCCESS, Some(info)),
            Err(status) => (status, None),
        };
        SvcMessage::from(RdpdrPdu::ClientDriveQueryVolumeInformationResponse(
            ClientDriveQueryVolumeInformationResponse::new(io, status, buffer),
        ))
    }

    /// 改属性：只有以写权限打开的进度文件能改大小（不超过上限）、改时间（忽略），删除、改名一律拒绝
    fn set_information(&mut self, io: DeviceIoRequest, info: &FileInformationClass) -> NtStatus {
        match self.handles.get(&io.file_id) {
            None => NtStatus::INVALID_HANDLE,
            Some(Handle { node: Node::Progress, write: true, .. }) => match info {
                FileInformationClass::Basic(_) => NtStatus::SUCCESS,
                FileInformationClass::EndOfFile(eof) => match usize::try_from(eof.end_of_file) {
                    Ok(len) if len <= PROGRESS_MAX => {
                        self.progress.resize(len, 0);
                        self.progress_changed = true;
                        NtStatus::SUCCESS
                    }
                    _ => NtStatus::DISK_FULL,
                },
                FileInformationClass::Allocation(a) => match usize::try_from(a.allocation_size) {
                    Ok(len) if len <= PROGRESS_MAX => NtStatus::SUCCESS,
                    _ => NtStatus::DISK_FULL,
                },
                _ => NtStatus::ACCESS_DENIED,
            },
            Some(_) => NtStatus::ACCESS_DENIED,
        }
    }

    /// 列根目录。第一次（initial_query）带匹配模式：`*`、`*.*` 列全部，否则按整名找；之后每次给一条，
    /// 列完回 STATUS_NO_MORE_FILES（第一次就没有的回 STATUS_NO_SUCH_FILE）
    fn query_directory(&mut self, io: DeviceIoRequest, class: &FileInformationClassLevel, initial: bool, path: &str) -> SvcMessage {
        let result = self.next_entry(io.file_id, initial, path);
        let (status, buffer) = match result {
            Ok(node) => {
                let name = self.name(node).to_owned();
                let (size, attributes) = (self.size(node), Self::attributes(node));
                let t = FILE_TIME;
                let buffer = match *class {
                    FileInformationClassLevel::FILE_DIRECTORY_INFORMATION => {
                        FileInformationClass::Directory(FileDirectoryInformation::new(t, t, t, t, size, attributes, name))
                    }
                    FileInformationClassLevel::FILE_FULL_DIRECTORY_INFORMATION => FileInformationClass::FullDirectory(
                        FileFullDirectoryInformation::new(t, t, t, t, size, attributes, name),
                    ),
                    FileInformationClassLevel::FILE_BOTH_DIRECTORY_INFORMATION => FileInformationClass::BothDirectory(
                        FileBothDirectoryInformation::new(t, t, t, t, size, attributes, name),
                    ),
                    // IronRDP 只把这四种交过来
                    _ => FileInformationClass::Names(FileNamesInformation::new(name)),
                };
                (NtStatus::SUCCESS, Some(buffer))
            }
            Err(status) => (status, None),
        };
        SvcMessage::from(RdpdrPdu::ClientDriveQueryDirectoryResponse(ClientDriveQueryDirectoryResponse {
            device_io_reply: DeviceIoResponse::new(io, status),
            buffer,
        }))
    }

    fn next_entry(&mut self, file_id: u32, initial: bool, path: &str) -> Result<Node, NtStatus> {
        let entries = self.entries();
        let matched = if initial {
            Some(match path.strip_prefix('\\') {
                Some("*" | "*.*") => entries,
                Some(_) => match parse_path(path) {
                    Path::Name(name) => self.lookup(name).into_iter().collect(),
                    _ => Vec::new(),
                },
                None => Vec::new(),
            })
        } else {
            None
        };
        let handle = self.handles.get_mut(&file_id).ok_or(NtStatus::INVALID_HANDLE)?;
        if handle.node != Node::Root {
            return Err(NtStatus::NOT_A_DIRECTORY);
        }
        if let Some(matched) = matched {
            handle.scan = Some((matched, 0));
        }
        let Some((list, next)) = &mut handle.scan else { return Err(NtStatus::NO_MORE_FILES) };
        match list.get(*next) {
            Some(node) => {
                *next += 1;
                Ok(*node)
            }
            None if initial => Err(NtStatus::NO_SUCH_FILE),
            None => Err(NtStatus::NO_MORE_FILES),
        }
    }

    fn io(&mut self, req: ServerDriveIoRequest) -> Vec<SvcMessage> {
        let message = match req {
            ServerDriveIoRequest::ServerCreateDriveRequest(req) => self.create(req),
            ServerDriveIoRequest::DeviceCloseRequest(req) => {
                let io = req.device_io_request;
                let status = if self.handles.remove(&io.file_id).is_some() { NtStatus::SUCCESS } else { NtStatus::INVALID_HANDLE };
                SvcMessage::from(RdpdrPdu::DeviceCloseResponse(DeviceCloseResponse {
                    device_io_response: DeviceIoResponse::new(io, status),
                }))
            }
            ServerDriveIoRequest::DeviceReadRequest(req) => self.read(req.device_io_request, req.length, req.offset),
            ServerDriveIoRequest::DeviceWriteRequest(req) => {
                self.write(req.device_io_request, req.offset, &req.write_data)
            }
            ServerDriveIoRequest::ServerDriveQueryInformationRequest(req) => {
                self.query_information(req.device_io_request, &req.file_info_class_lvl)
            }
            ServerDriveIoRequest::ServerDriveQueryVolumeInformationRequest(req) => {
                self.query_volume(req.device_io_request, &req.fs_info_class_lvl)
            }
            ServerDriveIoRequest::ServerDriveQueryDirectoryRequest(req) => {
                self.query_directory(req.device_io_request, &req.file_info_class_lvl, req.initial_query != 0, &req.path)
            }
            ServerDriveIoRequest::ServerDriveSetInformationRequest(req) => {
                let status = self.set_information(req.device_io_request.clone(), &req.set_buffer);
                match ClientDriveSetInformationResponse::new(&req, status) {
                    Ok(response) => SvcMessage::from(RdpdrPdu::ClientDriveSetInformationResponse(response)),
                    Err(_) => return Vec::new(),
                }
            }
            ServerDriveIoRequest::DeviceFlushBuffersRequest(req) => {
                let io = req.device_io_request;
                let status = if self.handles.contains_key(&io.file_id) { NtStatus::SUCCESS } else { NtStatus::INVALID_HANDLE };
                SvcMessage::from(RdpdrPdu::DeviceFlushBuffersResponse(DeviceFlushBuffersResponse {
                    device_io_response: DeviceIoResponse::new(io, status),
                }))
            }
            // 不实现字节锁：回成功不等于给了什么权限，读写照样按上面的规则
            ServerDriveIoRequest::ServerDriveLockControlRequest(req) => {
                let io = req.device_io_request;
                let status = if self.handles.contains_key(&io.file_id) { NtStatus::SUCCESS } else { NtStatus::INVALID_HANDLE };
                SvcMessage::from(RdpdrPdu::ClientDriveLockControlResponse(ClientDriveLockControlResponse::new(io, status)))
            }
            ServerDriveIoRequest::DeviceControlRequest(req) => device_control(req),
            // 没报“支持安全信息”这项能力，Windows 不该来问；来了就拒绝
            ServerDriveIoRequest::ServerDriveQuerySecurityRequest(req) => {
                SvcMessage::from(RdpdrPdu::ClientDriveQuerySecurityResponse(ClientDriveQuerySecurityResponse {
                    device_io_response: DeviceIoResponse::new(req.device_io_request, NtStatus::NOT_SUPPORTED),
                    security_descriptor: None,
                }))
            }
            ServerDriveIoRequest::ServerDriveSetSecurityRequest(req) => {
                SvcMessage::from(RdpdrPdu::ClientDriveSetSecurityResponse(ClientDriveSetSecurityResponse {
                    device_io_response: DeviceIoResponse::new(req.device_io_request, NtStatus::ACCESS_DENIED),
                    length: 0,
                }))
            }
            // 目录变化通知：内容只由宿主改，没有要通知的。和 FreeRDP 一样不回复（Windows 把它一直挂着，盘撤掉时作废）；
            // 不留任何状态，服务器发多少个都不占内存
            ServerDriveIoRequest::ServerDriveNotifyChangeDirectoryRequest(_) => return Vec::new(),
        };
        vec![message]
    }
}

/// 设备控制（FSCTL / IOCTL）一律不支持
fn device_control(req: DeviceControlRequest<AnyIoCtlCode>) -> SvcMessage {
    SvcMessage::from(RdpdrPdu::DeviceControlResponse(DeviceControlResponse::new(req, NtStatus::NOT_SUPPORTED, None)))
}

impl RdpdrBackend for MemDrive {
    /// 新一轮初始化（重新连上设备通道、登录前后 Windows 重来一遍）：打开着的作废，文件留着，IronRDP 随后重新公布
    fn reset(&mut self) -> PduResult<()> {
        self.accepted = false;
        self.handles.clear();
        Ok(())
    }

    fn add_drive(&mut self, _device_id: u32) -> PduResult<()> {
        Ok(())
    }

    /// IronRDP 撤设备前调这里；不挂起请求，没有要取消的
    fn remove_drive(&mut self, _device_id: u32) -> PduResult<Vec<SvcMessage>> {
        self.handles.clear();
        Ok(Vec::new())
    }

    fn handle_server_device_announce_response(&mut self, pdu: ServerDeviceAnnounceResponse) -> PduResult<()> {
        if pdu.device_id == self.device {
            if pdu.result_code == NtStatus::SUCCESS {
                self.accepted = true;
                self.events.push(DriveEvent::Accepted);
            } else {
                // 被拒绝后 IronRDP 会撤掉设备；这边也清空，之后再要公布得重新放文件
                self.clear();
                self.events.push(DriveEvent::Rejected);
            }
        }
        Ok(())
    }

    /// 没有公布智能卡，服务器不该来；不回复
    fn handle_scard_call(&mut self, _req: DeviceControlRequest<ScardIoCtlCode>, _call: ScardCall) -> PduResult<Vec<SvcMessage>> {
        Ok(Vec::new())
    }

    fn handle_drive_io_request(&mut self, req: ServerDriveIoRequest) -> PduResult<Vec<SvcMessage>> {
        Ok(self.io(req))
    }
}

#[cfg(test)]
mod tests {
    use ironrdp_rdpdr::pdu::efs::{
        DeviceReadRequest, DeviceWriteRequest, FileEndOfFileInformation, FileDispositionInformation, MajorFunction,
        MinorFunction, SharedAccess,
    };

    use super::*;

    const SCRIPT: &[u8] = b"Write-Output 'installing'\r\n";

    fn drive() -> MemDrive {
        let mut d = MemDrive { device: DEVICE_ID, ..Default::default() };
        d.set_files(DriveFiles::new(vec![("install.ps1".into(), SCRIPT.to_vec())]).unwrap());
        d
    }

    fn io(major: MajorFunction, file_id: u32) -> DeviceIoRequest {
        DeviceIoRequest { device_id: DEVICE_ID, file_id, completion_id: 7, major_function: major, minor_function: MinorFunction::from(0) }
    }

    /// 编出来的回复：DeviceIoResponse 头（RDPDR 头 4 字节 + 设备号 + 完成号 + 状态）后面的部分
    fn encode(message: SvcMessage) -> Vec<u8> {
        message.encode_unframed_pdu().unwrap()
    }

    fn status_of(bytes: &[u8]) -> u32 {
        u32::from_le_bytes(bytes[12..16].try_into().unwrap())
    }

    fn open_with(d: &mut MemDrive, path: &str, access: DesiredAccess, disposition: CreateDisposition, options: CreateOptions) -> Result<u32, u32> {
        let req = DeviceCreateRequest {
            device_io_request: io(MajorFunction::Create, 0),
            desired_access: access,
            allocation_size: 0,
            file_attributes: FileAttributes::empty(),
            shared_access: SharedAccess::all(),
            create_disposition: disposition,
            create_options: options,
            path: path.into(),
        };
        let bytes = encode(d.create(req));
        match status_of(&bytes) {
            0 => Ok(u32::from_le_bytes(bytes[16..20].try_into().unwrap())),
            status => Err(status),
        }
    }

    fn open(d: &mut MemDrive, path: &str) -> Result<u32, u32> {
        open_with(d, path, DesiredAccess::GENERIC_READ, CreateDisposition::FILE_OPEN, CreateOptions::empty())
    }

    fn open_write(d: &mut MemDrive, path: &str, disposition: CreateDisposition) -> Result<u32, u32> {
        open_with(d, path, DesiredAccess::GENERIC_WRITE, disposition, CreateOptions::FILE_NON_DIRECTORY_FILE)
    }

    fn read(d: &mut MemDrive, file_id: u32, length: u32, offset: u64) -> (u32, Vec<u8>) {
        let req = DeviceReadRequest { device_io_request: io(MajorFunction::Read, file_id), length, offset };
        let bytes = encode(d.io(ServerDriveIoRequest::DeviceReadRequest(req)).remove(0));
        let len = usize::try_from(u32::from_le_bytes(bytes[16..20].try_into().unwrap())).unwrap();
        (status_of(&bytes), bytes[20..20 + len].to_vec())
    }

    fn write(d: &mut MemDrive, file_id: u32, offset: u64, data: &[u8]) -> u32 {
        let req = DeviceWriteRequest { device_io_request: io(MajorFunction::Write, file_id), offset, write_data: data.to_vec() };
        status_of(&encode(d.io(ServerDriveIoRequest::DeviceWriteRequest(req)).remove(0)))
    }

    const NOT_FOUND: u32 = STATUS_OBJECT_NAME_NOT_FOUND;
    const INVALID: u32 = 0xC000_0033;
    const DENIED: u32 = 0xC000_0022;

    #[test]
    fn whitelisted_file_is_readable_case_insensitively() {
        let mut d = drive();
        for path in ["\\install.ps1", "\\INSTALL.PS1", "\\Install.Ps1"] {
            let id = open(&mut d, path).unwrap();
            assert_eq!(read(&mut d, id, 4096, 0), (0, SCRIPT.to_vec()));
        }
        // 根目录能打开（列目录要用），进度文件一开始是空的
        assert!(open(&mut d, "").is_ok());
        assert!(open(&mut d, "\\").is_ok());
        let id = open(&mut d, "\\progress.txt").unwrap();
        assert_eq!(read(&mut d, id, 10, 0), (0, Vec::new()));
    }

    #[test]
    fn paths_outside_the_whitelist_are_refused() {
        let mut d = drive();
        for path in ["\\other.ps1", "\\install.ps", "\\install.ps1x", "\\ınstall.ps1", "\\install\u{2024}ps1"] {
            assert_eq!(open(&mut d, path), Err(NOT_FOUND), "{path}");
        }
        for path in [
            "install.ps1",                   // 不以 \ 开头
            "\\..\\install.ps1",             // 路径穿越
            "\\..",
            "\\.",
            "\\sub\\install.ps1",            // 子目录
            "\\\\install.ps1",               // 两个 \
            "\\C:\\Windows\\win.ini",        // 盘符
            "C:\\install.ps1",
            "\\\\server\\share\\install.ps1", // UNC
            "\\\\?\\C:\\install.ps1",
            "\\install.ps1.",                // 结尾的点和空格
            "\\install.ps1 ",
            "\\install.ps1. . ",
            "\\install.ps1:stream",          // 交换数据流
            "\\install.ps1::$DATA",
            "\\progress.txt:hidden",
            "\\install.ps1/",
            "\\*",
            "\\install?ps1",
            "\\install.ps1\0.txt",
            "\\install.ps1\n",
        ] {
            assert_eq!(open(&mut d, path), Err(INVALID), "{path:?}");
        }
    }

    #[test]
    fn creating_deleting_and_writing_read_only_files_is_refused() {
        let mut d = drive();
        // 新建任何文件
        assert_eq!(open_write(&mut d, "\\new.txt", CreateDisposition::FILE_CREATE), Err(DENIED));
        assert_eq!(open_write(&mut d, "\\new.txt", CreateDisposition::FILE_OVERWRITE_IF), Err(DENIED));
        // 覆盖或写只读文件
        assert_eq!(open_write(&mut d, "\\install.ps1", CreateDisposition::FILE_OVERWRITE_IF), Err(DENIED));
        assert_eq!(open_write(&mut d, "\\install.ps1", CreateDisposition::FILE_OPEN), Err(DENIED));
        assert_eq!(open_write(&mut d, "\\install.ps1", CreateDisposition::FILE_CREATE), Err(0xC000_0035));
        // 删除（删除权限或关闭时删除）、改权限，进度文件也不行
        for path in ["\\install.ps1", "\\progress.txt", "\\"] {
            assert_eq!(open_with(&mut d, path, DesiredAccess::DELETE, CreateDisposition::FILE_OPEN, CreateOptions::empty()), Err(DENIED));
            assert_eq!(
                open_with(&mut d, path, DesiredAccess::GENERIC_READ, CreateDisposition::FILE_OPEN, CreateOptions::FILE_DELETE_ON_CLOSE),
                Err(DENIED)
            );
            assert_eq!(open_with(&mut d, path, DesiredAccess::WRITE_DAC, CreateDisposition::FILE_OPEN, CreateOptions::empty()), Err(DENIED));
        }
        // 只读打开的句柄写不进去，也不能删除、改名、改大小
        let id = open(&mut d, "\\install.ps1").unwrap();
        assert_eq!(write(&mut d, id, 0, b"x"), DENIED);
        for info in [
            FileInformationClass::Disposition(FileDispositionInformation { delete_pending: 1 }),
            FileInformationClass::EndOfFile(FileEndOfFileInformation { end_of_file: 0 }),
        ] {
            assert_eq!(u32::from(d.set_information(io(MajorFunction::SetInformation, id), &info)), DENIED);
        }
        assert_eq!(read(&mut d, id, 4096, 0).1, SCRIPT);
        // 进度文件能写也不能删除
        let id = open_write(&mut d, "\\progress.txt", CreateDisposition::FILE_OPEN_IF).unwrap();
        let delete = FileInformationClass::Disposition(FileDispositionInformation { delete_pending: 1 });
        assert_eq!(u32::from(d.set_information(io(MajorFunction::SetInformation, id), &delete)), DENIED);
    }

    #[test]
    fn reads_past_the_end_and_huge_lengths_are_bounded() {
        let mut d = drive();
        let id = open(&mut d, "\\install.ps1").unwrap();
        assert_eq!(read(&mut d, id, 5, 6), (0, SCRIPT[6..11].to_vec()));
        assert_eq!(read(&mut d, id, u32::MAX, 0), (0, SCRIPT.to_vec()));
        for offset in [SCRIPT.len() as u64, 1 << 40, u64::MAX] {
            assert_eq!(read(&mut d, id, u32::MAX, offset), (0, Vec::new()), "{offset}");
        }
        // 文件比一次能读的多时只给 READ_MAX
        let big = vec![7u8; READ_MAX as usize + 10];
        d.set_files(DriveFiles::new(vec![("big.bin".into(), big)]).unwrap());
        let id = open(&mut d, "\\big.bin").unwrap();
        assert_eq!(read(&mut d, id, u32::MAX, 0).1.len(), READ_MAX as usize);
        assert_eq!(read(&mut d, id, u32::MAX, u64::from(READ_MAX)).1.len(), 10);
    }

    /// 安装中途换文件（撤掉任务文件、放取消标记）时进度留着；撤掉再公布才清空
    #[test]
    fn replacing_files_keeps_progress_until_unshared() {
        let mut d = drive();
        let id = open_write(&mut d, "\\progress.txt", CreateDisposition::FILE_OPEN_IF).unwrap();
        assert_eq!(write(&mut d, id, 0, b"step 1\n"), 0);
        d.set_files(DriveFiles::new(vec![("install.ps1".into(), SCRIPT.to_vec()), ("cancel.txt".into(), b"1".to_vec())]).unwrap());
        assert_eq!(d.progress, b"step 1\n");
        assert!(open(&mut d, "\\cancel.txt").is_ok());
        d.clear();
        d.set_files(DriveFiles::new(vec![("install.ps1".into(), SCRIPT.to_vec())]).unwrap());
        assert!(d.progress.is_empty());
    }

    /// 脚本报到后宿主撤掉任务文件：Windows 正开着的进度文件不能作废（真机上作废后脚本卡死），别的文件位置不变
    #[test]
    fn replacing_files_keeps_open_handles() {
        let mut d = MemDrive::default();
        d.set_files(DriveFiles::new(vec![("setup.ps1".into(), SCRIPT.to_vec()), ("job.json".into(), b"secret".to_vec())]).unwrap());
        let progress = open_write(&mut d, "\\progress.txt", CreateDisposition::FILE_OPEN_IF).unwrap();
        let job = open(&mut d, "\\job.json").unwrap();
        let script = open(&mut d, "\\setup.ps1").unwrap();
        assert_eq!(write(&mut d, progress, 0, b"hello\n"), 0);
        // 撤掉任务文件，加上取消标记
        d.set_files(DriveFiles::new(vec![("setup.ps1".into(), SCRIPT.to_vec()), ("cancel.txt".into(), b"1".to_vec())]).unwrap());
        assert_eq!(write(&mut d, progress, u64::MAX, b"more\n"), 0, "进度文件的文件号还能用");
        assert_eq!(d.progress, b"hello\nmore\n");
        assert_eq!(read(&mut d, script, 1 << 20, 0), (0, SCRIPT.to_vec()), "脚本的文件号还指着脚本");
        assert_eq!(read(&mut d, job, 1 << 20, 0), (0, Vec::new()), "任务文件的内容已清空，开着的文件号也读不到");
        assert!(open(&mut d, "\\job.json").is_err());
        assert!(open(&mut d, "\\cancel.txt").is_ok());
        assert_eq!(d.entries().len(), 3, "列目录不出现空位：脚本、取消标记、进度文件");
    }

    /// 一件事做完只清空、不撤掉：文件读不到了，进度清空，盘还在，下一件事的文件照常能放
    #[test]
    fn park_empties_the_drive_but_keeps_it() {
        let mut d = drive();
        let id = open_write(&mut d, "\\progress.txt", CreateDisposition::FILE_OPEN_IF).unwrap();
        assert_eq!(write(&mut d, id, 0, b"done\n"), 0);
        d.park();
        // 进度文件还开着：只留空位，位置不变
        assert!(d.shared && d.progress.is_empty() && d.files.iter().all(|(name, data)| name.is_empty() && data.is_empty()));
        assert_eq!(d.entries(), [Node::Progress]);
        assert!(open(&mut d, "\\install.ps1").is_err());
        assert!(open(&mut d, "\\").is_ok());
        d.set_files(DriveFiles::new(vec![("setup.ps1".into(), SCRIPT.to_vec())]).unwrap());
        assert!(open(&mut d, "\\setup.ps1").is_ok());
    }

    #[test]
    fn progress_writes_are_capped() {
        let mut d = drive();
        let id = open_write(&mut d, "\\progress.txt", CreateDisposition::FILE_OVERWRITE_IF).unwrap();
        assert_eq!(write(&mut d, id, 0, b"10%\n"), 0);
        assert_eq!(write(&mut d, id, u64::MAX, b"20%\n"), 0, "全 1 的偏移是追加");
        assert_eq!(d.take_events(), [DriveEvent::Progress(b"10%\n20%\n".to_vec())]);
        assert!(d.take_events().is_empty(), "没变就不再报");
        // 正好写满可以，多一个字节整次拒绝，内容不变
        assert_eq!(write(&mut d, id, 0, &vec![b'a'; PROGRESS_MAX]), 0);
        assert_eq!(write(&mut d, id, PROGRESS_MAX as u64, b"x"), 0xC000_007F);
        assert_eq!(write(&mut d, id, 1, &vec![b'b'; PROGRESS_MAX]), 0xC000_007F);
        for offset in [1 << 32, 1 << 63, u64::MAX - 1] {
            assert_eq!(write(&mut d, id, offset, b"x"), 0xC000_007F, "{offset}");
        }
        assert_eq!(d.progress.len(), PROGRESS_MAX);
        // 改大小也不能超
        let eof = |n| FileInformationClass::EndOfFile(FileEndOfFileInformation { end_of_file: n });
        assert_eq!(u32::from(d.set_information(io(MajorFunction::SetInformation, id), &eof(PROGRESS_MAX as i64 + 1))), 0xC000_007F);
        assert_eq!(u32::from(d.set_information(io(MajorFunction::SetInformation, id), &eof(-1))), 0xC000_007F);
        assert_eq!(u32::from(d.set_information(io(MajorFunction::SetInformation, id), &eof(3))), 0);
        assert_eq!(d.progress, b"aaa");
        // 只读打开的进度文件不能写
        let ro = open(&mut d, "\\progress.txt").unwrap();
        assert_eq!(write(&mut d, ro, 0, b"x"), DENIED);
        // 覆盖打开会清空
        open_write(&mut d, "\\progress.txt", CreateDisposition::FILE_OVERWRITE_IF).unwrap();
        assert!(d.progress.is_empty());
    }

    #[test]
    fn open_files_are_limited_and_ids_are_reused() {
        let mut d = drive();
        let ids: Vec<u32> = (0..OPEN_MAX).map(|_| open(&mut d, "\\install.ps1").unwrap()).collect();
        assert_eq!(open(&mut d, "\\install.ps1"), Err(STATUS_TOO_MANY_OPENED_FILES));
        assert!(!ids.contains(&0));
        // 关掉一个再开就行；关不存在的文件号报无效句柄，不影响别的
        let close = |d: &mut MemDrive, id| {
            let req = ironrdp_rdpdr::pdu::efs::DeviceCloseRequest { device_io_request: io(MajorFunction::Close, id) };
            status_of(&encode(d.io(ServerDriveIoRequest::DeviceCloseRequest(req)).remove(0)))
        };
        assert_eq!(close(&mut d, ids[3]), 0);
        assert_eq!(close(&mut d, ids[3]), 0xC000_0008);
        assert_eq!(close(&mut d, 0xDEAD_BEEF), 0xC000_0008);
        assert!(open(&mut d, "\\install.ps1").is_ok());
        // 文件号转一圈回到开头时跳过 0 和还开着的
        assert_eq!(open(&mut d, "\\install.ps1"), Err(STATUS_TOO_MANY_OPENED_FILES));
        d.last_id = u32::MAX - 1;
        assert_eq!((close(&mut d, ids[0]), close(&mut d, ids[1])), (0, 0));
        assert_eq!(open(&mut d, "\\install.ps1"), Ok(u32::MAX));
        assert_eq!(open(&mut d, "\\install.ps1"), Ok(ids[0]));
        assert_eq!(close(&mut d, u32::MAX), 0);
        assert_eq!(open(&mut d, "\\install.ps1"), Ok(ids[1]), "{ids:?}");
        // 不存在的文件号读写都只回错误
        assert_eq!(read(&mut d, 0x1234_5678, 10, 0).0, 0xC000_0008);
        assert_eq!(write(&mut d, 0x1234_5678, 0, b"x"), 0xC000_0008);
    }

    #[test]
    fn unknown_information_classes_get_an_error_not_a_crash() {
        let mut d = drive();
        let id = open(&mut d, "\\install.ps1").unwrap();
        for class in [0u32, 6, 22, 34, 0xFFFF_FFFF] {
            let bytes = encode(d.query_information(io(MajorFunction::QueryInformation, id), &FileInformationClassLevel::from(class)));
            assert_eq!(status_of(&bytes), 0xC000_00BB, "{class}");
        }
        for class in [0u32, 2, 6, 11, 0xFFFF_FFFF] {
            let bytes = encode(d.query_volume(io(MajorFunction::QueryVolumeInformation, id), &FileSystemInformationClassLevel::from(class)));
            assert_eq!(status_of(&bytes), 0xC000_00BB, "{class}");
        }
        let bytes = encode(d.query_information(io(MajorFunction::QueryInformation, id), &FileInformationClassLevel::FILE_STANDARD_INFORMATION));
        assert_eq!(status_of(&bytes), 0);
        assert_eq!(i64::from_le_bytes(bytes[28..36].try_into().unwrap()), SCRIPT.len() as i64);
    }

    #[test]
    fn directory_listing_shows_only_the_whitelist() {
        let mut d = drive();
        let root = open(&mut d, "\\").unwrap();
        let class = FileInformationClassLevel::FILE_NAMES_INFORMATION;
        let mut names = Vec::new();
        let mut initial = true;
        loop {
            let bytes = encode(d.query_directory(io(MajorFunction::DirectoryControl, root), &class, initial, "\\*"));
            initial = false;
            if status_of(&bytes) != 0 {
                assert_eq!(status_of(&bytes), 0x8000_0006);
                break;
            }
            let len = usize::try_from(u32::from_le_bytes(bytes[28..32].try_into().unwrap())).unwrap();
            let units: Vec<u16> = bytes[32..32 + len].chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            names.push(String::from_utf16(&units).unwrap());
        }
        assert_eq!(names, ["install.ps1", "progress.txt"]);
        // 按名字找：有的给一条，没有的、带路径的报找不到
        let one = encode(d.query_directory(io(MajorFunction::DirectoryControl, root), &class, true, "\\INSTALL.PS1"));
        assert_eq!(status_of(&one), 0);
        for pattern in ["\\nope", "\\..\\*", "*", "\\sub\\*", ""] {
            let none = encode(d.query_directory(io(MajorFunction::DirectoryControl, root), &class, true, pattern));
            assert_eq!(status_of(&none), 0xC000_000F, "{pattern}");
        }
        // 对文件列目录不行
        let file = open(&mut d, "\\install.ps1").unwrap();
        let bytes = encode(d.query_directory(io(MajorFunction::DirectoryControl, file), &class, true, "\\*"));
        assert_eq!(status_of(&bytes), 0xC000_0103);
    }

    #[test]
    fn unshared_drive_serves_nothing() {
        let mut d = drive();
        let id = open(&mut d, "\\install.ps1").unwrap();
        d.clear();
        assert_eq!(open(&mut d, "\\install.ps1"), Err(STATUS_NO_SUCH_DEVICE));
        assert_eq!(read(&mut d, id, 10, 0).0, 0xC000_0008);
    }

    #[test]
    fn announce_response_is_reported() {
        let mut d = drive();
        d.handle_server_device_announce_response(ServerDeviceAnnounceResponse { device_id: DEVICE_ID, result_code: NtStatus::SUCCESS })
            .unwrap();
        assert_eq!(d.take_events(), [DriveEvent::Accepted]);
        d.handle_server_device_announce_response(ServerDeviceAnnounceResponse { device_id: DEVICE_ID, result_code: NtStatus::ACCESS_DENIED })
            .unwrap();
        assert_eq!(d.take_events(), [DriveEvent::Rejected]);
        assert!(!d.shared);
    }

    #[test]
    fn host_file_names_are_validated() {
        let ok = |name: &str| DriveFiles::new(vec![(name.into(), Vec::new())]).is_ok();
        for name in ["install.ps1", "Setup-2025.4.exe", "a_b"] {
            assert!(ok(name), "{name}");
        }
        for name in [
            "", ".hidden", "trailing.", "a b", "a\\b", "a/b", "a:b", "..", "中文.txt", "CON", "con.txt", "COM1.log", "lpt9",
            "progress.txt", "PROGRESS.TXT", &"a".repeat(NAME_MAX + 1),
        ] {
            assert!(!ok(name), "{name:?}");
        }
        assert!(ok("COM10"), "保留名只有 COM1～COM9");
        let dup = DriveFiles::new(vec![("a.txt".into(), Vec::new()), ("A.TXT".into(), Vec::new())]);
        assert_eq!(dup, Err(DriveError::DuplicateName("A.TXT".into())));
        let many = (0..=FILES_MAX).map(|i| (format!("f{i}"), Vec::new())).collect();
        assert_eq!(DriveFiles::new(many), Err(DriveError::TooManyFiles));
        assert!(matches!(DriveFiles::new(vec![("big".into(), vec![0; FILE_MAX + 1])]), Err(DriveError::TooLarge(_))));
        let half = || vec![0; FILES_TOTAL_MAX / 2];
        let files = vec![("a".into(), half()), ("b".into(), half()), ("c".into(), vec![0])];
        assert!(matches!(DriveFiles::new(files), Err(DriveError::TooLarge(_))));
        let debug = format!("{:?}", DriveFiles::new(vec![("a.txt".into(), b"secret".to_vec())]).unwrap());
        assert!(!debug.contains("secret"), "{debug}");
    }

    #[test]
    fn progress_text_is_decoded_and_sanitized() {
        assert_eq!(progress_lines(b"step 1\r\nstep 2\n\n"), ["step 1", "step 2"]);
        let utf16: Vec<u8> = [0xFF, 0xFE].into_iter().chain("下载中\r\n50%".encode_utf16().flat_map(u16::to_le_bytes)).collect();
        assert_eq!(progress_lines(&utf16), ["下载中", "50%"]);
        assert_eq!(progress_lines(b"\xEF\xBB\xBFok"), ["ok"]);
        assert_eq!(progress_lines(b"\x1b[31mred\xff"), ["\\u{1b}[31mred\u{FFFD}"]);
        assert_eq!(progress_lines("a\u{202E}b".as_bytes()), ["a\\u{202e}b"]);
        let many: String = (0..PROGRESS_LINES_MAX + 5).map(|i| format!("{i}\n")).collect();
        let lines = progress_lines(many.as_bytes());
        assert_eq!((lines.len(), lines[0].as_str()), (PROGRESS_LINES_MAX, "5"));
        assert_eq!(progress_lines("x".repeat(1000).as_bytes())[0].chars().count(), PROGRESS_LINE_CHARS + 1);
    }

    /// 通道收到乱七八糟的数据时不报错（报错会让整个会话以协议错误结束）
    #[test]
    fn channel_swallows_garbage() {
        let mut channel = DriveChannel::new("evershell-test".into());
        for payload in [&[][..], &[0x72], &[0x72, 0x44, 0xFF, 0xFF], &[0x72, 0x44, 0x52, 0x49, 1, 0, 0, 0], &[0u8; 64]] {
            assert!(channel.process(payload).is_ok());
        }
        assert_eq!(channel.max_message_size(), Some(MESSAGE_MAX));
        // 没公布过就撤掉不出错，也不发东西
        assert!(channel.unshare().is_empty());
    }
}
