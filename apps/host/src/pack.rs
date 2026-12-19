//! 打包用：`evershell-host pack <输出目录> <文件>…`。把被控端程序、图标程序压缩成安装包（apps/host-setup）
//! 要嵌进去的数据：每个文件一个 `<文件名>.lzms`（Windows 自带的压缩接口，LZMS 算法，缓冲模式），再写一个
//! `payload.txt`，一行一个文件：`文件名 原始大小 SHA-256`。安装包解压后按它核对。
//! 由 `scripts/win-build.sh host-package` 调用，不给使用者用。

use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};
use windows::Win32::Storage::Compression::{
    COMPRESS_ALGORITHM_LZMS, COMPRESSOR_HANDLE, CloseCompressor, Compress, CreateCompressor,
};

pub fn pack(args: &[String]) -> Result<()> {
    let [out, files @ ..] = args else {
        bail!("用法：evershell-host pack <输出目录> <文件>…");
    };
    if files.is_empty() {
        bail!("用法：evershell-host pack <输出目录> <文件>…");
    }
    let out = PathBuf::from(out);
    std::fs::create_dir_all(&out)?;
    let mut manifest = String::new();
    for f in files {
        let path = PathBuf::from(f);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .context("文件名不对")?
            .to_string();
        let data = std::fs::read(&path).with_context(|| format!("读不了 {f}"))?;
        let packed = compress(&data)?;
        std::fs::write(out.join(format!("{name}.lzms")), &packed)?;
        let sum: [u8; 32] = Sha256::digest(&data).into();
        let hex: String = sum.iter().map(|b| format!("{b:02x}")).collect();
        manifest.push_str(&format!("{name} {} {hex}\n", data.len()));
        println!("{name}: {} → {} 字节", data.len(), packed.len());
    }
    std::fs::write(out.join("payload.txt"), manifest)?;
    Ok(())
}

fn compress(data: &[u8]) -> Result<Vec<u8>> {
    unsafe {
        let mut h = COMPRESSOR_HANDLE::default();
        CreateCompressor(COMPRESS_ALGORITHM_LZMS, None, &mut h).context("CreateCompressor")?;
        let mut out = vec![0u8; data.len() + data.len() / 2 + 65536];
        let mut n = 0usize;
        let r = Compress(
            h,
            Some(data.as_ptr().cast()),
            data.len(),
            Some(out.as_mut_ptr().cast()),
            out.len(),
            &mut n,
        );
        let _ = CloseCompressor(h);
        r.context("Compress")?;
        out.truncate(n);
        Ok(out)
    }
}
