# EverShell 高性能组件：经远程桌面安装、更新、卸载的启动器（docs/specs/high-performance-v2.md「EverShell 这边」）。
#
# EverShell 把本脚本、安装包 EverShellHostSetup.exe、任务 host-job.txt、本次编号 run.txt 放进内存虚拟盘 \\tsclient\EverShell，
# 在「运行」窗口里以登录用户的身份（不提升）启动本脚本。本脚本：
#   1. 把安装包复制到自己的临时目录（不从网络位置直接运行，免得 Windows 另弹「打开文件 - 安全警告」），核对 SHA-256；
#   2. 请求提升（用户账户控制，使用者单击一次「是」）运行一小段 PowerShell：它先看临时目录里的放行标记 go 还在不在，
#      在才再核对一次 SHA-256 并运行安装包（/quiet，卸载是 /uninstall /quiet），把退出码交回来。
#      EverShell 超时或取消时本脚本删掉放行标记：之后才单击「是」也什么都不执行；
#   3. 进度一行一个 JSON 追加到虚拟盘的 progress.txt：{"r":编号,"t":hello|confirm|installing|before|result|denied|error|cancelled,…}，只有 ASCII。
#
# 取消：虚拟盘上的 cancel.txt 是本次编号，或 run.txt 换成了别的编号、读不到（远程桌面断了），都按取消处理。
# 兼容 Windows PowerShell 5.1；函数名不用单个字母（会撞上自带的别名）。

$SystemDir = [Environment]::SystemDirectory
$env:PSModulePath = [System.IO.Path]::Combine($SystemDir, 'WindowsPowerShell\v1.0\Modules')
Set-StrictMode -Version 1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Drive = '\\tsclient\EverShell'
$ProgressFile = "$Drive\progress.txt"
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$PowerShellExe = [System.IO.Path]::Combine($SystemDir, 'WindowsPowerShell\v1.0\powershell.exe')
$InstalledExe = [System.IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'EverShell Host\evershell-host.exe')

function Read-DriveText([string]$Name) {
    try { return ([System.IO.File]::ReadAllText("$Drive\$Name", $Utf8NoBom)).Trim() } catch { return $null }
}

$RunId = Read-DriveText 'run.txt'
if (-not $RunId -or $RunId -notmatch '^[0-9a-f]{8,64}$') { exit 2 }

# 只写 ASCII 的值（编号、十六进制、数字、我们自己起的种类名）
function Write-Step([string]$Kind, [string]$Extra = '') {
    $line = '{"r":"' + $RunId + '","t":"' + $Kind + '"' + $Extra + '}'
    for ($i = 0; $i -lt 5; $i++) {
        try {
            [System.IO.File]::AppendAllText($ProgressFile, $line + "`r`n", $Utf8NoBom)
            return
        } catch { Start-Sleep -Milliseconds 200 }
    }
}

function Test-Cancelled {
    $run = Read-DriveText 'run.txt'
    if ($run -ne $RunId) { return $true }
    return ((Read-DriveText 'cancel.txt') -eq $RunId)
}

function Get-Sha256([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $stream = [System.IO.File]::OpenRead($Path)
        try { return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant() } finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
}

Write-Step 'hello'

# 任务：action=install|update|uninstall，sha256=安装包的 SHA-256
$Action = $null
$Expected = $null
$jobText = Read-DriveText 'host-job.txt'
if ($jobText) {
    foreach ($row in ($jobText -split "`n")) {
        $kv = $row.Trim() -split '=', 2
        if ($kv.Count -eq 2) {
            if ($kv[0] -eq 'action') { $Action = $kv[1] }
            if ($kv[0] -eq 'sha256') { $Expected = $kv[1] }
        }
    }
}
if (@('install', 'update', 'uninstall') -notcontains $Action -or $Expected -notmatch '^[0-9a-f]{64}$') {
    Write-Step 'error' ',"code":"job"'
    exit 3
}
$Arguments = '/quiet'
if ($Action -eq 'uninstall') { $Arguments = '/uninstall /quiet' }

# 已安装的程序文件的 SHA-256（更新前后各一次，EverShell 拿来核对更新确实生效）
function Write-Installed([string]$Kind) {
    $hash = ''
    try { if (Test-Path -LiteralPath $InstalledExe) { $hash = Get-Sha256 $InstalledExe } } catch {}
    Write-Step $Kind (',"h":"' + $hash + '"')
}

$WorkDir = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), 'EverShellHost-' + $RunId)
$Setup = [System.IO.Path]::Combine($WorkDir, 'EverShellHostSetup.exe')
$Go = [System.IO.Path]::Combine($WorkDir, 'go')
try {
    [void][System.IO.Directory]::CreateDirectory($WorkDir)
    [System.IO.File]::Copy("$Drive\EverShellHostSetup.exe", $Setup, $true)
} catch {
    Write-Step 'error' ',"code":"copy"'
    exit 4
}
if ((Get-Sha256 $Setup) -ne $Expected) {
    Write-Step 'error' ',"code":"hash"'
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
    exit 5
}
if (Test-Cancelled) {
    Write-Step 'cancelled'
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
    exit 6
}
Write-Installed 'before'
[System.IO.File]::WriteAllText($Go, $RunId, $Utf8NoBom)

# 提升后执行的一小段：放行标记还在才运行，运行前再核对一次安装包。核对用的句柄一直拿到安装程序结束
# （只许别人读，不许改、删、换），免得临时目录里的安装包在「核对完、还没运行」的空当被本机的普通程序换掉。路径在单引号里（路径本身的单引号写成两个）；
# 退出码 1223 表示「没有放行」（同 Windows 的 ERROR_CANCELLED），1224 表示安装包被换过
$GoQ = $Go -replace "'", "''"
$SetupQ = $Setup -replace "'", "''"
# 提升后的 PowerShell 是全新的进程：先把模块路径收回到系统目录，再用任何命令。不然第一条命令触发自动加载时，
# 会先去使用者「文档」里的模块目录找同名模块，本机的普通程序放一个假的就能以管理员身份运行（2026-12-23 实测）。
# 设环境变量和下面查放行标记都只用 .NET，不经过命令
$Inner = "`$ErrorActionPreference='Stop';" +
    "`$env:PSModulePath=[System.IO.Path]::Combine([Environment]::SystemDirectory,'WindowsPowerShell\v1.0\Modules');" +
    "if (-not [System.IO.File]::Exists('$GoQ')) { exit 1223 };" +
    "`$s=[System.Security.Cryptography.SHA256]::Create();" +
    "`$f=[System.IO.File]::Open('$SetupQ',[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read);" +
    "`$h=([BitConverter]::ToString(`$s.ComputeHash(`$f)) -replace '-','').ToLowerInvariant();" +
    "if (`$h -ne '$Expected') { `$f.Dispose(); exit 1224 };" +
    "`$p=Start-Process -FilePath '$SetupQ' -ArgumentList '$Arguments' -Wait -PassThru;`$f.Dispose();exit `$p.ExitCode"
$Encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($Inner))

# 请求提升会一直等到使用者在「用户账户控制」里选好：放到另一个线程里做，这边接着看取消标记
$State = [hashtable]::Synchronized(@{ started = $false; done = $false; exit = $null; error = $null })
$Worker = [PowerShell]::Create()
[void]$Worker.AddScript({
    param($Exe, $Encoded, $State)
    try {
        $p = Start-Process -FilePath $Exe -ArgumentList @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $Encoded) -Verb RunAs -WindowStyle Hidden -PassThru
        # 先取一次句柄，之后才拿得到提升后进程的退出码
        $null = $p.Handle
        $State.started = $true
        $p.WaitForExit()
        $State.exit = $p.ExitCode
    } catch {
        $code = 0
        $e = $_.Exception
        while ($e) {
            if ($e -is [System.ComponentModel.Win32Exception]) { $code = $e.NativeErrorCode; break }
            $e = $e.InnerException
        }
        $State.error = $code
    }
    $State.done = $true
}).AddArgument($PowerShellExe).AddArgument($Encoded).AddArgument($State)

Write-Step 'confirm'
$Handle = $Worker.BeginInvoke()
$Reported = $false
$Withdrawn = $false
$Deadline = [DateTime]::UtcNow.AddMinutes(20)
while (-not $State.done -and [DateTime]::UtcNow -lt $Deadline) {
    if ($State.started -and -not $Reported) {
        Write-Step 'installing'
        $Reported = $true
    }
    # 还没提升就被取消（含 EverShell 那边超时）：撤掉放行标记，之后才单击「是」也什么都不执行
    if (-not $State.started -and -not $Withdrawn -and (Test-Cancelled)) {
        Remove-Item -LiteralPath $Go -Force -ErrorAction SilentlyContinue
        $Withdrawn = $true
        Write-Step 'cancelled'
    }
    Start-Sleep -Milliseconds 300
}
if ($State.started -and -not $Reported) { Write-Step 'installing' }
Remove-Item -LiteralPath $Go -Force -ErrorAction SilentlyContinue

if ($null -ne $State.error) {
    if ($State.error -eq 1223) { Write-Step 'denied' } else { Write-Step 'error' (',"code":"launch","n":' + [int]$State.error) }
} elseif ($null -ne $State.exit) {
    if ($State.exit -eq 1223) {
        if (-not $Withdrawn) { Write-Step 'cancelled' }
    } elseif ($State.exit -eq 1224) {
        Write-Step 'error' ',"code":"hash"'
    } else {
        Write-Installed 'after'
        Write-Step 'result' (',"code":' + [int]$State.exit)
    }
} elseif (-not $Withdrawn) {
    Write-Step 'error' ',"code":"timeout"'
}
try { $Worker.Dispose() } catch {}
# 安装程序已经结束（或没开始），临时目录可以删了
if ($State.done) { Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue }
