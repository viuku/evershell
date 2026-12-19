//! 会话密钥到封装记录：握手摘要、HKDF 派生两个方向的钥匙、ChaCha20-Poly1305 封装、两种记录的编解码。
//!
//! 不用 NTLM 自带的封装（RC4）。NTLM 只用来证明「对方知道这个账户的密码」并给出一把双方共有的会话密钥；
//! 之后的一切由这里负责。
//!
//! - **握手摘要** `th` = SHA-256（标签、版本、通道绑定、双方随机数、三条 NTLM 消息，每段带长度）。
//!   **通道绑定**是外层 TLS 用的证书的 SHA-256 指纹：主控端填它实际看到的对端证书，被控端填自己的证书。
//!   有人在中间终结 TLS（自己出一张证书）时两边填的不同，摘要不同，钥匙不同，封装记录打不开，登记失败。
//! - **钥匙**：HKDF-SHA256，盐 = 标签 ‖ 版本 ‖ 主控端随机数 ‖ 被控端随机数，输入 = NTLM 会话密钥；
//!   `info` 分别是「c2s」「s2c」加 `th`，得到两个方向各一把 32 字节的钥匙。
//! - **记录**：nonce = 方向（1 字节）‖ 3 个 0 ‖ 序号（8 字节大端）；附加数据 = 标签 ‖ 方向 ‖ 序号 ‖ `th`。
//!   两个方向的钥匙不同、附加数据里又有方向，反射（把对方的记录原样发回去）打不开；
//!   序号由收方自己数，重放、乱序打不开；随机数每次连接都新取，别的连接录下的记录打不开。

use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::wire::{NONCE_LEN, Reader, WireError};

const LABEL: &[u8] = b"evershell/hp-enroll/v1";
/// airhand 的公钥（X25519）和中继证书指纹（SHA-256）都是 32 字节
pub const KEY_LEN: usize = 32;
/// 设备名最多多少个字符（Unicode 标量）
pub const MAX_DEVICE_NAME: usize = 64;
/// 控制码、版本号这类短文字的上限
pub const MAX_SHORT_TEXT: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub(crate) enum Direction {
    ClientToServer = 1,
    ServerToClient = 2,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub(crate) enum CryptoError {
    #[error("会话密钥不合规")]
    WeakSessionKey,
    #[error("记录打不开")]
    Open,
}

pub(crate) fn random_nonce() -> [u8; NONCE_LEN] {
    let mut n = [0u8; NONCE_LEN];
    getrandom::fill(&mut n).expect("系统随机数不可用");
    n
}

/// 通道绑定的长度：外层 TLS 证书的 SHA-256 指纹
pub const BINDING_LEN: usize = 32;

/// 握手摘要：绑定版本、通道绑定（外层 TLS 的证书指纹）、双方随机数和三条 NTLM 消息的原文
pub(crate) fn transcript_hash(
    version: u16,
    binding: &[u8; BINDING_LEN],
    client_nonce: &[u8; NONCE_LEN],
    server_nonce: &[u8; NONCE_LEN],
    negotiate: &[u8],
    challenge: &[u8],
    authenticate: &[u8],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(LABEL);
    h.update(b"/transcript");
    h.update(version.to_be_bytes());
    h.update(b"/tls-cert-sha256");
    h.update(binding);
    h.update(client_nonce);
    h.update(server_nonce);
    for part in [negotiate, challenge, authenticate] {
        h.update((part.len() as u32).to_be_bytes());
        h.update(part);
    }
    h.finalize().into()
}

/// 两个方向的钥匙。`ChaCha20Poly1305` 开了 zeroize，销毁时清零
pub(crate) struct Keys {
    c2s: ChaCha20Poly1305,
    s2c: ChaCha20Poly1305,
    th: [u8; 32],
}

impl std::fmt::Debug for Keys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Keys(..)")
    }
}

impl Keys {
    pub(crate) fn derive(
        session_key: &[u8],
        version: u16,
        client_nonce: &[u8; NONCE_LEN],
        server_nonce: &[u8; NONCE_LEN],
        th: [u8; 32],
    ) -> Result<Self, CryptoError> {
        // NTLM 的会话密钥是 16 字节。短于 16 字节或全 0（匿名登录时会这样）一律不收
        if session_key.len() < 16 || session_key.iter().all(|&b| b == 0) {
            return Err(CryptoError::WeakSessionKey);
        }
        let mut salt = Vec::with_capacity(LABEL.len() + 5 + 2 + 2 * NONCE_LEN);
        salt.extend_from_slice(LABEL);
        salt.extend_from_slice(b"/salt");
        salt.extend_from_slice(&version.to_be_bytes());
        salt.extend_from_slice(client_nonce);
        salt.extend_from_slice(server_nonce);
        let hk = Hkdf::<Sha256>::new(Some(&salt), session_key);
        let key = |dir: &[u8]| {
            let mut info = Vec::with_capacity(LABEL.len() + 4 + 32);
            info.extend_from_slice(LABEL);
            info.extend_from_slice(dir);
            info.extend_from_slice(&th);
            let mut out = Zeroizing::new([0u8; 32]);
            hk.expand(&info, &mut out[..])
                .expect("32 字节远小于 HKDF 的输出上限");
            ChaCha20Poly1305::new_from_slice(&out[..]).expect("钥匙固定 32 字节")
        };
        Ok(Self {
            c2s: key(b"/c2s"),
            s2c: key(b"/s2c"),
            th,
        })
    }

    fn cipher(&self, dir: Direction) -> &ChaCha20Poly1305 {
        match dir {
            Direction::ClientToServer => &self.c2s,
            Direction::ServerToClient => &self.s2c,
        }
    }

    fn nonce_and_aad(&self, dir: Direction, seq: u64) -> (Nonce, Vec<u8>) {
        let mut nonce = [0u8; 12];
        nonce[0] = dir as u8;
        nonce[4..].copy_from_slice(&seq.to_be_bytes());
        let mut aad = Vec::with_capacity(LABEL.len() + 1 + 8 + 32);
        aad.extend_from_slice(LABEL);
        aad.push(dir as u8);
        aad.extend_from_slice(&seq.to_be_bytes());
        aad.extend_from_slice(&self.th);
        (Nonce::from(nonce), aad)
    }

    pub(crate) fn seal(&self, dir: Direction, seq: u64, plain: &[u8]) -> Vec<u8> {
        let (nonce, aad) = self.nonce_and_aad(dir, seq);
        self.cipher(dir)
            .encrypt(
                &nonce,
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .expect("记录远小于 ChaCha20 的上限")
    }

    pub(crate) fn open(
        &self,
        dir: Direction,
        seq: u64,
        sealed: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
        let (nonce, aad) = self.nonce_and_aad(dir, seq);
        self.cipher(dir)
            .decrypt(
                &nonce,
                Payload {
                    msg: sealed,
                    aad: &aad,
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| CryptoError::Open)
    }
}

/// 主控端交给被控端的东西
#[derive(Clone, PartialEq, Eq)]
pub struct ClientRecord {
    /// 主控端的 airhand 公钥
    pub client_key: [u8; KEY_LEN],
    /// 设备名（给被控端的「已配对设备」列表看）
    pub device_name: String,
}

impl std::fmt::Debug for ClientRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClientRecord")
            .field("client_key", &hex(&self.client_key))
            .field("device_name", &self.device_name)
            .finish()
    }
}

/// 被控端交给主控端的东西
#[derive(Clone, PartialEq, Eq)]
pub struct HostRecord {
    /// 被控端的 airhand 公钥（以后的连接钉住它）
    pub host_key: [u8; KEY_LEN],
    /// 被控端内嵌中继的证书指纹（SHA-256，钉住）
    pub relay_fp: [u8; KEY_LEN],
    /// 向内嵌中继报的固定控制码
    pub code: String,
    /// 被控端程序的版本
    pub program_version: String,
    /// airhand 协议的版本（两端必须一致）
    pub airhand_version: String,
}

// 控制码相当于「找到这台电脑」的门牌号，加上配对过的公钥才能连；不打印它，免得进日志
impl std::fmt::Debug for HostRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostRecord")
            .field("host_key", &hex(&self.host_key))
            .field("relay_fp", &hex(&self.relay_fp))
            .field("code", &"..")
            .field("program_version", &self.program_version)
            .field("airhand_version", &self.airhand_version)
            .finish()
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

const CLIENT_RECORD_TAG: u8 = 0xc1;
const HOST_RECORD_TAG: u8 = 0x51;

impl ClientRecord {
    pub(crate) fn encode(&self) -> Result<Zeroizing<Vec<u8>>, WireError> {
        check_device_name(&self.device_name)?;
        let mut out = Zeroizing::new(vec![CLIENT_RECORD_TAG]);
        out.extend_from_slice(&self.client_key);
        put_text(&mut out, &self.device_name)?;
        Ok(out)
    }

    pub(crate) fn decode(b: &[u8]) -> Result<Self, WireError> {
        let mut r = Reader(b);
        if r.u8()? != CLIENT_RECORD_TAG {
            return Err(WireError::Malformed);
        }
        let client_key = r.array()?;
        let device_name = get_text(&mut r)?;
        check_device_name(&device_name)?;
        r.finish()?;
        Ok(Self {
            client_key,
            device_name,
        })
    }
}

impl HostRecord {
    pub(crate) fn encode(&self) -> Result<Zeroizing<Vec<u8>>, WireError> {
        self.check()?;
        let mut out = Zeroizing::new(vec![HOST_RECORD_TAG]);
        out.extend_from_slice(&self.host_key);
        out.extend_from_slice(&self.relay_fp);
        put_text(&mut out, &self.code)?;
        put_text(&mut out, &self.program_version)?;
        put_text(&mut out, &self.airhand_version)?;
        Ok(out)
    }

    pub(crate) fn decode(b: &[u8]) -> Result<Self, WireError> {
        let mut r = Reader(b);
        if r.u8()? != HOST_RECORD_TAG {
            return Err(WireError::Malformed);
        }
        let rec = Self {
            host_key: r.array()?,
            relay_fp: r.array()?,
            code: get_text(&mut r)?,
            program_version: get_text(&mut r)?,
            airhand_version: get_text(&mut r)?,
        };
        r.finish()?;
        rec.check()?;
        Ok(rec)
    }

    /// 控制码、版本号只收可见的 ASCII（不含空格），1～64 个字符
    fn check(&self) -> Result<(), WireError> {
        for s in [&self.code, &self.program_version, &self.airhand_version] {
            if s.is_empty() || s.len() > MAX_SHORT_TEXT || !s.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err(WireError::Malformed);
            }
        }
        if self.host_key == [0; KEY_LEN] || self.relay_fp == [0; KEY_LEN] {
            return Err(WireError::Malformed);
        }
        Ok(())
    }
}

/// 设备名：1～64 个字符，不含控制字符，首尾不是空白
pub(crate) fn check_device_name(s: &str) -> Result<(), WireError> {
    let n = s.chars().count();
    if n == 0 || n > MAX_DEVICE_NAME || s.chars().any(char::is_control) || s.trim() != s {
        return Err(WireError::Malformed);
    }
    Ok(())
}

fn put_text(out: &mut Vec<u8>, s: &str) -> Result<(), WireError> {
    let b = s.as_bytes();
    let len = u8::try_from(b.len()).map_err(|_| WireError::Malformed)?;
    out.push(len);
    out.extend_from_slice(b);
    Ok(())
}

fn get_text(r: &mut Reader<'_>) -> Result<String, WireError> {
    let len = usize::from(r.u8()?);
    let b = r.take(len)?;
    String::from_utf8(b.to_vec()).map_err(|_| WireError::Malformed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(session_key: &[u8], cn: u8, sn: u8) -> Keys {
        keys_bound(session_key, cn, sn, &[7; 32])
    }

    fn keys_bound(session_key: &[u8], cn: u8, sn: u8, binding: &[u8; 32]) -> Keys {
        let th = transcript_hash(1, binding, &[cn; 32], &[sn; 32], b"n", b"c", b"a");
        Keys::derive(session_key, 1, &[cn; 32], &[sn; 32], th).unwrap()
    }

    #[test]
    fn same_inputs_give_the_same_keys_on_both_sides() {
        let a = keys(&[3; 16], 1, 2);
        let b = keys(&[3; 16], 1, 2);
        let sealed = a.seal(Direction::ClientToServer, 0, b"hello");
        assert_eq!(
            &b.open(Direction::ClientToServer, 0, &sealed).unwrap()[..],
            b"hello"
        );
    }

    #[test]
    fn anything_different_fails_to_open() {
        let a = keys(&[3; 16], 1, 2);
        let sealed = a.seal(Direction::ClientToServer, 0, b"hello");
        // 别的会话密钥、别的随机数（另一次连接）
        assert!(
            keys(&[4; 16], 1, 2)
                .open(Direction::ClientToServer, 0, &sealed)
                .is_err()
        );
        assert!(
            keys(&[3; 16], 9, 2)
                .open(Direction::ClientToServer, 0, &sealed)
                .is_err()
        );
        assert!(
            keys(&[3; 16], 1, 9)
                .open(Direction::ClientToServer, 0, &sealed)
                .is_err()
        );
        // 反射：同一把钥匙对，反方向
        assert!(a.open(Direction::ServerToClient, 0, &sealed).is_err());
        // 乱序、重放到别的序号
        assert!(a.open(Direction::ClientToServer, 1, &sealed).is_err());
        // 改一个比特、截断
        let mut bad = sealed.clone();
        bad[0] ^= 1;
        assert!(a.open(Direction::ClientToServer, 0, &bad).is_err());
        assert!(
            a.open(Direction::ClientToServer, 0, &sealed[..sealed.len() - 1])
                .is_err()
        );
        assert!(a.open(Direction::ClientToServer, 0, &[]).is_err());
        // 通道绑定不同（有人在中间终结了 TLS）
        assert!(
            keys_bound(&[3; 16], 1, 2, &[8; 32])
                .open(Direction::ClientToServer, 0, &sealed)
                .is_err()
        );
        // 握手摘要不同（NTLM 消息被改过）
        let th = transcript_hash(1, &[7; 32], &[1; 32], &[2; 32], b"n", b"X", b"a");
        let other = Keys::derive(&[3; 16], 1, &[1; 32], &[2; 32], th).unwrap();
        assert!(other.open(Direction::ClientToServer, 0, &sealed).is_err());
    }

    #[test]
    fn weak_session_keys_are_refused() {
        let th = [0; 32];
        assert_eq!(
            Keys::derive(&[0; 16], 1, &[1; 32], &[2; 32], th).unwrap_err(),
            CryptoError::WeakSessionKey
        );
        assert_eq!(
            Keys::derive(&[1; 15], 1, &[1; 32], &[2; 32], th).unwrap_err(),
            CryptoError::WeakSessionKey
        );
        assert_eq!(
            Keys::derive(&[], 1, &[1; 32], &[2; 32], th).unwrap_err(),
            CryptoError::WeakSessionKey
        );
    }

    #[test]
    fn transcript_is_length_delimited() {
        // 消息之间的边界挪动，摘要必须不同
        let a = transcript_hash(1, &[9; 32], &[0; 32], &[0; 32], b"ab", b"c", b"");
        let b = transcript_hash(1, &[9; 32], &[0; 32], &[0; 32], b"a", b"bc", b"");
        assert_ne!(a, b);
    }

    fn host() -> HostRecord {
        HostRecord {
            host_key: [1; 32],
            relay_fp: [2; 32],
            code: "EVERSHELL-FIXED".into(),
            program_version: "0.1.0".into(),
            airhand_version: "0.5.1".into(),
        }
    }

    #[test]
    fn records_round_trip() {
        let c = ClientRecord {
            client_key: [5; 32],
            device_name: "测试用的 Mac".into(),
        };
        assert_eq!(ClientRecord::decode(&c.encode().unwrap()).unwrap(), c);
        let h = host();
        assert_eq!(HostRecord::decode(&h.encode().unwrap()).unwrap(), h);
    }

    #[test]
    fn records_reject_bad_fields() {
        for name in ["", " 前面有空格", "带\n换行", &"长".repeat(65)] {
            let c = ClientRecord {
                client_key: [5; 32],
                device_name: name.into(),
            };
            assert!(c.encode().is_err(), "{name:?}");
        }
        let mut h = host();
        h.code = "有中文".into();
        assert!(h.encode().is_err());
        let mut h = host();
        h.program_version = String::new();
        assert!(h.encode().is_err());
        let mut h = host();
        h.host_key = [0; 32];
        assert!(h.encode().is_err());
        // 类型标记不对：把主控端记录当被控端记录解
        let c = ClientRecord {
            client_key: [5; 32],
            device_name: "x".into(),
        }
        .encode()
        .unwrap();
        assert!(HostRecord::decode(&c).is_err());
        // 多一个字节
        let mut b = host().encode().unwrap().to_vec();
        b.push(0);
        assert!(HostRecord::decode(&b).is_err());
    }

    #[test]
    fn host_record_debug_hides_the_code() {
        let s = format!("{:?}", host());
        assert!(!s.contains("EVERSHELL-FIXED"), "{s}");
    }
}
