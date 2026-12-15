#!/bin/sh
# 兼容性实测矩阵（docs/handbook/compatibility.md）：用 Docker 起各版本的 SSH 服务器，跑“连真服务器”的测试。
#
#   scripts/compat-matrix.sh up [名字…]   起服务器容器、在容器里编测试程序（第一次约 5 分钟）；带容器名只重做那几台
#   scripts/compat-matrix.sh test          跑测试，日志和汇总在 target/compat/logs/
#   scripts/compat-matrix.sh down          删掉容器和卷；加 --images 连基础镜像一起删
#   scripts/compat-matrix.sh all           up、test、down 依次跑
#
# 测四样：
#   1. 容器里：real_server 测试编成 Linux 静态程序，在服务器容器里以测试用户运行、连 127.0.0.1
#      （它的 SFTP 部分要在服务器本机看文件，只能这样跑）。监控采到的内存总量和磁盘列表也记进汇总，
#      其中 debian13、alpine 两台限制了内存（见 mem_limit），应显示限制的大小
#   2. 探针（也在容器里）：主机密钥、钥匙对不上能否拦下、密码、走 PAM 的键盘交互、旧算法（开关前后各一次）
#   3. 监控的 awk：同一份 /proc 快照分别交给 mawk、gawk、BusyBox awk，输出应一字不差
#   4. 本机经网络：real_server 里不碰本机文件的几项、桌面端 session 测试里的终端几项，连容器
#   5. Ctrl-C 后多久停下：同一个测试在容器里（不经转发）和本机（经两层转发）各跑一次，
#      输出命令用 yes 和 yes | cat 各一次（老的 yes 一行写一次，yes | cat 整块写）
#
# Docker 在别的机器上时，设 DOCKER_HOST=ssh://用户@地址（密钥用 ssh-agent 或 ~/.ssh/config 配好）；
# 容器端口只绑那台机器的 127.0.0.1，经同一个 SSH 转发到本机同号端口（测试会核对端口号，两头要一样）。
# 容器里下载软件包要走代理时设 COMPAT_PROXY=http://地址:端口。
# 测试用的密钥、密码在 up 时临时生成，放在 target/compat/，down 时删掉。
# 容器、卷都以 evershell-compat- 开头；用到的端口 22110–22179。
set -e
cd "$(dirname "$0")/.."
. scripts/dev-env.sh

dir=$PWD/target/compat
logs=$dir/logs
prefix=evershell-compat

# 名字 镜像 要发布的端口
SERVERS="debian13 debian:trixie 22110
ubuntu2404 ubuntu:24.04 22120 22121 22122
ubuntu2204 ubuntu:22.04 22130
ubuntu2004 ubuntu:20.04 22140 22141
centos7 centos:7 22150 22151
alpine alpine:3.25 22160 22161"
BUILD_IMAGE=rust:alpine

# 跑测试的服务器：端口 容器 用哪把私钥 并行几个测试 说明
# Dropbear 2019.78 不认 Ed25519，用 ECDSA；Dropbear 默认同一来源最多 5 个没登录完的连接，超了直接断开，所以并行数压到 2
TARGETS="22110 debian13 client_key 4 OpenSSH（Debian 13）
22120 ubuntu2404 client_key 4 OpenSSH（Ubuntu 24.04）
22130 ubuntu2204 client_key 4 OpenSSH（Ubuntu 22.04，awk 为 gawk）
22140 ubuntu2004 client_key 4 OpenSSH（Ubuntu 20.04）
22141 ubuntu2004 client_ecdsa 2 Dropbear（Ubuntu 20.04）
22150 centos7 client_key 4 OpenSSH（CentOS 7）
22160 alpine client_key 4 OpenSSH（Alpine，BusyBox）
22161 alpine client_key 2 Dropbear（Alpine）"
# 每台都用三种私钥各登录一次
KEYS="client_key client_rsa client_ecdsa"

# 旧算法：端口 说明（配置在 server-setup.sh 里，都在 ubuntu2004 容器上）
LEGACY="22170 全部旧算法：group14-sha1 + aes-cbc + hmac-sha1 + ssh-rsa
22171 密钥交换只有 diffie-hellman-group14-sha1
22172 密钥交换只有 diffie-hellman-group1-sha1
22173 密钥交换只有 diffie-hellman-group-exchange-sha1
22174 加密只有 aes-cbc
22175 加密只有 3des-cbc
22176 加密 aes-ctr、校验只有 hmac-sha1
22177 主机密钥签名只有 ssh-rsa（SHA-1）
22178 主机密钥是 1024 位 RSA
22179 主机密钥只有 ssh-dss（DSA）"

# 本机经网络跑的测试（不碰本机文件）
MAC_CORE_TESTS="exec_returns_output_and_exit_code monitor_two_consecutive_samples monitor_detail_and_system_info exec_timeout_gives_up_and_connection_survives sftp_reopens_after_sftp_server_is_killed"
MAC_DESKTOP_TESTS="real_openssh_through_session_manager advanced_settings_reach_the_server unacked_output_pauses_and_close_still_works yes_then_ctrl_c_through_session_manager"

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
  exit 2
}

# ---------- 写进容器的文件 ----------

write_files() {
  mkdir -p "$dir" "$logs"
  [ -f "$dir/client_key" ] || ssh-keygen -q -t ed25519 -N '' -C evershell-compat -f "$dir/client_key"
  [ -f "$dir/client_rsa" ] || ssh-keygen -q -t rsa -b 3072 -N '' -C evershell-compat-rsa -f "$dir/client_rsa"
  [ -f "$dir/client_ecdsa" ] || ssh-keygen -q -t ecdsa -b 256 -N '' -C evershell-compat-ecdsa -f "$dir/client_ecdsa"
  [ -f "$dir/wrong_host_key" ] || ssh-keygen -q -t ed25519 -N '' -C evershell-compat-wrong -f "$dir/wrong_host_key"
  [ -f "$dir/password" ] || LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 24 > "$dir/password"

  cat > "$dir/server-setup.sh" <<'SETUP'
#!/bin/sh
# 在服务器容器里以 root 运行：装 SSH 服务器、建测试用户 tester、按容器名起各个 sshd / dropbear。
# 参数：容器名（不含前缀）。环境变量：PASSWORD、PUBKEY
set -e
name=$1
. /etc/os-release
# 软件源偶尔回 502（经代理时常见），整步重试
retry() {
  n=1
  until "$@"; do
    [ "$n" -lt 5 ] || return 1
    echo "失败，3 秒后重试（第 $n 次）" >&2
    n=$((n + 1))
    sleep 3
  done
}
case "$ID" in
  debian|ubuntu)
    export DEBIAN_FRONTEND=noninteractive
    extra=
    case "$name" in
      debian13) extra="gawk busybox" ;;
      ubuntu2204) extra=gawk ;;
      ubuntu2004) extra=dropbear-bin ;;
    esac
    retry apt-get -o Acquire::Retries=3 update -qq
    retry apt-get -o Acquire::Retries=3 install -y -qq --no-install-recommends openssh-server openssh-sftp-server procps iproute2 $extra
    # 装了 gawk 后 awk 默认换成 gawk；Debian 13 这台要测默认的 mawk，换回去（gawk 只在对比 awk 时显式调用）
    if [ "$name" = debian13 ]; then update-alternatives --set awk /usr/bin/mawk; fi
    mkdir -p /run/sshd
    ;;
  centos)
    # CentOS 7 已停止维护，软件源搬到了 vault.centos.org
    sed -i -e 's/^mirrorlist=/#mirrorlist=/' -e 's|^#baseurl=http://mirror.centos.org|baseurl=http://vault.centos.org|' /etc/yum.repos.d/CentOS-*.repo
    retry yum install -y -q openssh-server procps-ng iproute
    ;;
  alpine)
    retry apk add --no-cache -q openssh openssh-sftp-server dropbear
    ;;
esac

if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/bash tester; else adduser -D -s /bin/sh tester; fi
echo "tester:$PASSWORD" | chpasswd
mkdir -p /home/tester/.ssh
printf '%s\n' "$PUBKEY" > /home/tester/.ssh/authorized_keys
chmod 700 /home/tester/.ssh
chmod 600 /home/tester/.ssh/authorized_keys
chown -R tester:tester /home/tester/.ssh
ssh-keygen -A >/dev/null

# 测试是并行跑的：放宽 MaxStartups；9.8 起的 PerSourcePenalties 会罚“连上不登录”的来源（桌面端测试每条先探一次指纹），关掉
psp=
if /usr/sbin/sshd -t -o PerSourcePenalties=no 2>/dev/null; then psp="PerSourcePenalties no"; fi

# 用发行版自带的 sshd_config，前面加上端口和改动的几项（sshd_config 里同一项以先出现的为准）
start_sshd() {
  conf=/etc/ssh/compat_$1.conf
  {
    echo "Port $1"
    echo "PidFile /run/compat_sshd_$1.pid"
    echo "MaxStartups 200"
    echo "LogLevel VERBOSE"
    [ -z "$psp" ] || echo "$psp"
    cat
    grep -Ev '^[[:space:]]*(Port|PidFile|MaxStartups|LogLevel)[[:space:]]' /etc/ssh/sshd_config
  } > "$conf"
  /usr/sbin/sshd -t -f "$conf" && /usr/sbin/sshd -f "$conf" -E "/var/log/compat_sshd_$1.log"
}

legacy() {
  port=$1
  shift
  printf '%s\n' "$@" | start_sshd "$port" || echo "旧算法 $port 起不来：这版 OpenSSH 不支持该配置" >&2
}

start_dropbear() {
  # dropbear 找 sftp-server 的路径是编译时定的；那里没有就报出来，再链过去
  want=$(tr -c '[:print:]' '\n' < "$(command -v dropbear)" | grep -o '/[a-z/]*sftp-server' | head -n1)
  have=$(ls /usr/lib/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/sftp-server 2>/dev/null | head -n1)
  echo "dropbear 找 sftp-server 的路径：${want:-没找到}"
  if [ -n "$want" ] && [ ! -e "$want" ]; then
    echo "dropbear 找的 sftp-server 在 $want，不存在，链到 $have" >&2
    mkdir -p "$(dirname "$want")" && ln -s "$have" "$want"
  fi
  mkdir -p /etc/dropbear
  nohup dropbear -F -E -R -p "$1" > "/var/log/compat_dropbear_$1.log" 2>&1 &
}

case "$name" in
  debian13) start_sshd 22110 < /dev/null ;;
  ubuntu2404)
    start_sshd 22120 < /dev/null
    # 走 PAM 的键盘交互：只开键盘交互；以及私钥通过后还要键盘交互
    printf '%s\n' 'UsePAM yes' 'PubkeyAuthentication no' 'PasswordAuthentication no' 'KbdInteractiveAuthentication yes' | start_sshd 22121
    printf '%s\n' 'UsePAM yes' 'PasswordAuthentication no' 'KbdInteractiveAuthentication yes' 'AuthenticationMethods publickey,keyboard-interactive' | start_sshd 22122
    ;;
  ubuntu2204) start_sshd 22130 < /dev/null ;;
  ubuntu2004)
    start_sshd 22140 < /dev/null
    start_dropbear 22141
    ssh-keygen -q -t rsa -b 1024 -N '' -f /etc/ssh/legacy_rsa1024
    ssh-keygen -q -t dsa -N '' -f /etc/ssh/legacy_dsa
    legacy 22170 'KexAlgorithms diffie-hellman-group14-sha1' 'Ciphers aes128-cbc,aes256-cbc' 'MACs hmac-sha1' 'HostKeyAlgorithms ssh-rsa'
    legacy 22171 'KexAlgorithms diffie-hellman-group14-sha1'
    legacy 22172 'KexAlgorithms diffie-hellman-group1-sha1'
    legacy 22173 'KexAlgorithms diffie-hellman-group-exchange-sha1'
    legacy 22174 'Ciphers aes128-cbc,aes192-cbc,aes256-cbc'
    legacy 22175 'Ciphers 3des-cbc'
    legacy 22176 'Ciphers aes128-ctr,aes192-ctr,aes256-ctr' 'MACs hmac-sha1'
    legacy 22177 'HostKeyAlgorithms ssh-rsa'
    legacy 22178 'HostKey /etc/ssh/legacy_rsa1024'
    legacy 22179 'HostKey /etc/ssh/legacy_dsa' 'HostKeyAlgorithms ssh-dss'
    ;;
  centos7)
    # CentOS 7 的 sshd 默认 UseDNS yes：反查来源地址。Docker Desktop 里这一步很慢，从本机经网络连过来时
    # 建连接约 3 秒、每开一个会话（每次执行命令、开 SFTP）还要约 5 秒，测试的时限会被它拖垮，与 EverShell 无关。
    # 关掉它测 EverShell 本身；要看慢 DNS 下的表现，去掉这一行重做这台（compatibility.md 里记了当时的结果）
    printf '%s\n' 'UseDNS no' | start_sshd 22150
    printf '%s\n' 'UseDNS no' 'UsePAM yes' 'PubkeyAuthentication no' 'PasswordAuthentication no' 'ChallengeResponseAuthentication yes' | start_sshd 22151
    ;;
  alpine)
    start_sshd 22160 < /dev/null
    start_dropbear 22161
    ;;
esac

echo "== $PRETTY_NAME"
/usr/sbin/sshd -V 2>&1 | grep -m1 OpenSSH || /usr/sbin/sshd -h 2>&1 | grep -m1 OpenSSH || true
if command -v dropbear >/dev/null 2>&1; then dropbear -V 2>&1 | head -n1; fi
awk -W version 2>/dev/null | head -n1 || true
awk --version 2>&1 | head -n1
grep -h '^Subsystem' /etc/ssh/sshd_config || true
SETUP

  # 探针：首次连接拿主机密钥、钥匙对不上能否拦下、按记录连接后认证并执行一条命令。只在编译容器里临时放进 ssh-core 的测试目录
  cat > "$dir/compat_probe.rs" <<'PROBE'
//! 兼容性实测的探针，由 scripts/compat-matrix.sh 在编译容器里临时放进来，不在仓库里。
use ssh_core::{Auth, ConnectConfig, Connection, Error, HostKey, HostKeyCheck, HostKeyProblem, connect_tcp, known_hosts};

fn auth() -> Auth {
    let password = std::env::var("PROBE_PASSWORD").ok();
    match std::env::var("PROBE_KEY") {
        Ok(path) => Auth::PrivateKey { pem: std::fs::read_to_string(path).unwrap(), passphrase: None, password },
        Err(_) => Auth::Password(password.unwrap_or_default()),
    }
}

async fn attempt(host: &str, port: u16, known_hosts: String) -> Result<Connection, Error> {
    let user = std::env::var("PROBE_USER").unwrap();
    let stream = connect_tcp(host, port).await?;
    let mut cfg = ConnectConfig::new(HostKeyCheck::KnownHosts { host: host.into(), port, known_hosts });
    // 连接设置的「允许旧加密算法」（docs/specs/legacy-algorithms.md）
    cfg.legacy_algorithms = std::env::var("PROBE_LEGACY").is_ok();
    Connection::connect(stream, &user, auth(), &cfg).await
}

#[tokio::test]
async fn probe() {
    let Ok(addr) = std::env::var("PROBE_ADDR") else { return };
    let (host, port) = addr.rsplit_once(':').unwrap();
    let port: u16 = port.parse().unwrap();

    let key = match attempt(host, port, String::new()).await {
        Err(Error::HostKey(p)) => match *p {
            HostKeyProblem::Unknown { key, .. } => key,
            other => return println!("PROBE hostkey FAIL 首次连接应要求确认，实际：{other}"),
        },
        Err(e) => return println!("PROBE connect FAIL {e}"),
        Ok(_) => return println!("PROBE hostkey FAIL 没有记录却连上了"),
    };
    println!("PROBE hostkey {} {}", key.algorithm, key.fingerprint);

    if let Ok(wrong) = std::env::var("PROBE_WRONG_HOSTKEY") {
        if wrong.starts_with(&format!("{} ", key.algorithm)) {
            let fake = HostKey { algorithm: key.algorithm.clone(), fingerprint: String::new(), openssh: wrong.trim().into() };
            match attempt(host, port, known_hosts::line_for(host, port, &fake)).await {
                Err(Error::HostKey(p)) if matches!(*p, HostKeyProblem::Changed { .. }) => println!("PROBE changed-key OK {p}"),
                Err(e) => println!("PROBE changed-key FAIL {e}"),
                Ok(_) => println!("PROBE changed-key FAIL 钥匙对不上却连上了"),
            }
        }
    }

    // 连接加认证的耗时：服务器不发 server-sig-algs 时，私钥登录前会多等它 1 秒
    let started = std::time::Instant::now();
    match attempt(host, port, known_hosts::line_for(host, port, &key)).await {
        Ok(conn) => {
            let took = started.elapsed().as_millis();
            match conn.exec("echo probe-ok").await {
                Ok(out) => println!("PROBE auth OK（连接加认证 {took} 毫秒）exec={:?}", out.stdout_lossy().trim()),
                Err(e) => println!("PROBE auth OK, exec FAIL {e}"),
            }
            let legacy: Vec<String> = conn.legacy_algorithms().into_iter().map(|a| a.name).collect();
            if !legacy.is_empty() {
                println!("PROBE legacy 用到的旧算法：{}", legacy.join("、"));
            }
            let _ = conn.disconnect().await;
        }
        Err(e) => println!("PROBE auth FAIL {e}"),
    }
}
PROBE

  # 监控采样里截进程信息的 awk 程序，从 monitor.rs 里原样抽出来（Rust 字符串的行尾续行去掉）
  sed -n "/awk 'BEGIN/,/}}'/p" crates/ssh-core/src/monitor.rs | sed 's/\\$//' | tr -d '\n' |
    sed -e "s/.*awk '//" -e "s/'.*//" > "$dir/procs.awk"
  echo >> "$dir/procs.awk"
}

# ---------- 起容器 ----------

proxy_env() {
  [ -z "$COMPAT_PROXY" ] || echo "-e http_proxy=$COMPAT_PROXY -e https_proxy=$COMPAT_PROXY"
}

# 限制内存的几台（docker run --memory 的值）：看监控显示的是容器的限制，还是整台机器（Docker 虚拟机）的内存。
# 其余几台不限，监控应显示整台机器的内存
mem_limit() { # 名字
  case "$1" in
    debian13) echo 1g ;;
    alpine) echo 512m ;;
  esac
}

setup_server() { # 名字 镜像 端口…
  name=$1 image=$2
  shift 2
  publish=
  for p in "$@"; do publish="$publish -p 127.0.0.1:$p:$p"; done
  limit=$(mem_limit "$name")
  [ -z "$limit" ] || limit="--memory $limit"
  docker rm -f "$prefix-$name" > /dev/null 2>&1 || true
  pull "$image"
  # shellcheck disable=SC2046,SC2086
  docker run -d --init --name "$prefix-$name" --hostname "compat-$name" $publish $limit $(proxy_env) \
    -v "$prefix-bin:/opt/compat:ro" "$image" tail -f /dev/null > /dev/null
  docker cp "$dir/server-setup.sh" "$prefix-$name:/root/server-setup.sh"
  PASSWORD=$(cat "$dir/password") PUBKEY=$(for k in $KEYS; do cat "$dir/$k.pub"; done) \
    docker exec -e PASSWORD -e PUBKEY "$prefix-$name" sh /root/server-setup.sh "$name"
  for k in $KEYS; do
    docker exec -i "$prefix-$name" sh -c "cat > /home/tester/$k && chown tester /home/tester/$k && chmod 600 /home/tester/$k" < "$dir/$k"
  done
}

build_tests() {
  docker rm -f "$prefix-build" > /dev/null 2>&1 || true
  # shellcheck disable=SC2046
  docker run -d --init --name "$prefix-build" $(proxy_env) -v "$prefix-bin:/out" -v "$prefix-cargo:/usr/local/cargo/registry" \
    "$BUILD_IMAGE" tail -f /dev/null > /dev/null
  docker exec "$prefix-build" mkdir -p /src
  # 工作区里的源码（含没提交的改动），不带 target
  git ls-files -z -c -o --exclude-standard -- Cargo.toml Cargo.lock crates vendor apps/desktop/src-tauri |
    COPYFILE_DISABLE=1 tar --null -T - -cf - | docker cp - "$prefix-build:/src"
  docker cp "$dir/compat_probe.rs" "$prefix-build:/src/crates/ssh-core/tests/compat_probe.rs"
  # Alpine 上编出来的是 musl 静态程序，CentOS 7、Alpine 上都能直接跑
  docker exec "$prefix-build" sh -c '
    set -e
    apk add -q --no-cache musl-dev gcc
    cd /src
    cargo test -p ssh-core --test real_server --test compat_probe --test shell --no-run --locked > /tmp/build.log 2>&1 || { tail -n 30 /tmp/build.log; exit 1; }
    for t in real_server compat_probe shell; do
      cp "$(sed -n "s|.*Executable tests/$t.rs (\(.*\))|\1|p" /tmp/build.log)" /out/$t
    done
    tail -n 3 /tmp/build.log
    ls -l /out'
}

# 镜像不在本地就拉，网络不稳时重试
pull() {
  docker image inspect "$1" > /dev/null 2>&1 && return 0
  for i in 1 2 3; do
    docker pull -q "$1" > /dev/null && return 0
    echo "拉取 $1 失败，重试（第 $i 次）" >&2
    sleep 3
  done
  return 1
}

# 不带参数：编测试程序、起全部服务器；带容器名（如 debian13）：只重做这几台，不重编
up() {
  docker version --format '引擎 {{.Server.Version}}（{{.Server.Os}}）' || { echo "连不上 Docker" >&2; exit 1; }
  write_files
  docker volume create "$prefix-bin" > /dev/null
  docker volume create "$prefix-cargo" > /dev/null
  echo "日志在 $logs/（setup-*.log、build.log）"
  pids=
  if [ $# -eq 0 ]; then
    { pull "$BUILD_IMAGE" && build_tests; } > "$logs/build.log" 2>&1 &
    pids=$!
  fi
  done_names=
  while read -r name image ports; do
    if [ $# -gt 0 ]; then
      case " $* " in *" $name "*) ;; *) continue ;; esac
    fi
    # shellcheck disable=SC2086
    setup_server "$name" "$image" $ports > "$logs/setup-$name.log" 2>&1 &
    pids="$pids $!"
    done_names="$done_names $name"
  done <<EOF
$SERVERS
EOF
  failed=
  for p in $pids; do wait "$p" || failed=1; done
  for name in $done_names; do
    echo "--- $name"
    sed -n '/^== /,$p' "$logs/setup-$name.log"
    grep -E '起不来|dropbear 找' "$logs/setup-$name.log" || true
    grep -q '^== ' "$logs/setup-$name.log" || tail -n 3 "$logs/setup-$name.log"
  done
  if [ $# -eq 0 ]; then
    echo "--- build"
    tail -n 6 "$logs/build.log"
  fi
  [ -z "$failed" ] || { echo "有步骤失败，看上面的日志；只重做某几台：$0 up 名字…" >&2; exit 1; }
}

# ---------- 跑测试 ----------

summary=
record() { # 说明 日志
  res=$(grep -h '^test result:' "$2" | tail -n1 | sed 's/; 0 ignored.*//')
  # 失败的测试名：最后一个 failures: 下面缩进四格的那几行
  bad=$(awk '/^failures:$/ { s = ""; on = 1; next } on && /^    [^ ]/ { s = s $1 " "; next } on && /^$/ { on = 0 } END { printf "%s", s }' "$2")
  line="$1：${res:-没有跑完，看 $(basename "$2")}${bad:+（失败：$bad）}"
  echo "$line"
  summary="$summary$line
"
}

# 监控第一次采样的内存总量和磁盘列表（real_server 的 monitor_two_consecutive_samples 打印的那行）。
# 限了内存的容器应显示限制的大小，磁盘应有容器的根目录 /、没有 /etc/hosts 这类单个文件
record_monitor() { # 说明 容器 日志
  snap=$(grep -m1 '第一次采样' "$3" || true)
  total=$(printf '%s' "$snap" | grep -o 'mem_total: [0-9]*' | grep -o '[0-9]*$' || true)
  mounts=$(printf '%s' "$snap" | grep -o 'mount: "[^"]*"' | sed -e 's/^mount: "//' -e 's/"$//' | paste -s -d ' ' - || true)
  limit=$(mem_limit "$2")
  if [ -n "$limit" ]; then limit="容器限制 $limit"; else limit="容器不限内存"; fi
  if [ -z "$total" ]; then
    line="$1 监控：没取到采样，看 $(basename "$3")"
  else
    line="$1 监控：内存总量 $(awk -v b="$total" 'BEGIN { printf "%.0f MiB", b / 1048576 }')（$limit），磁盘 ${mounts:-无}"
  fi
  echo "$line"
  summary="$summary$line
"
}

in_container() { # 容器 程序 [环境变量 NAME=值 或 NAME…] -- [测试参数…]
  c=$1 prog=$2
  shift 2
  envs=
  while [ "$1" != -- ]; do envs="$envs -e $1"; shift; done
  shift
  # shellcheck disable=SC2086
  docker exec -u tester -w /tmp -e HOME=/home/tester -e TMPDIR=/tmp $envs "$prefix-$c" "/opt/compat/$prog" "$@" < /dev/null
}

probe() { # 容器 端口 [环境变量…]
  pc=$1 pp=$2
  shift 2
  in_container "$pc" compat_probe "PROBE_ADDR=127.0.0.1:$pp" PROBE_USER=tester "$@" -- --nocapture 2>&1 | grep '^PROBE' || true
}

forward_start() {
  case "$DOCKER_HOST" in
    ssh://*) dest=${DOCKER_HOST#ssh://} ;;
    *) return 0 ;;
  esac
  sshport=
  case "$dest" in *:*) sshport="-p ${dest##*:}" dest=${dest%:*} ;; esac
  forwards=
  for p in $(echo "$TARGETS" | awk '{print $1}'); do forwards="$forwards -L $p:127.0.0.1:$p"; done
  # shellcheck disable=SC2086
  ssh -N -o ExitOnForwardFailure=yes -o BatchMode=yes $sshport $forwards "$dest" < /dev/null &
  fwd=$!
  trap 'kill $fwd 2>/dev/null' EXIT
  scripts/wait-for.sh --port 22110 --timeout 20 --quiet
}

run_tests() {
  write_files
  rm -f "$logs"/test-*.log "$logs/summary.txt"
  home=/home/tester
  pw=$(cat "$dir/password")
  PROBE_WRONG_HOSTKEY=$(cut -d' ' -f1,2 "$dir/wrong_host_key.pub")
  export PROBE_WRONG_HOSTKEY

  echo "== 1. 容器里跑 real_server（全部，含 SFTP）"
  while read -r port c key threads label; do
    e2e="SSH_E2E_ADDR=127.0.0.1:$port SSH_E2E_USER=tester SSH_E2E_KEY=$home/$key"
    # shellcheck disable=SC2086
    in_container "$c" real_server $e2e -- --test-threads="$threads" > "$logs/test-in-$port.log" 2>&1 || true
    # shellcheck disable=SC2086
    in_container "$c" real_server $e2e -- monitor_ --nocapture --test-threads=1 > "$logs/test-monitor-$port.log" 2>&1 || true
    record "$label 容器里" "$logs/test-in-$port.log"
    record_monitor "$label 容器里" "$c" "$logs/test-monitor-$port.log"
  done <<EOF
$TARGETS
EOF

  echo "== 2. 探针：主机密钥、认证"
  {
    while read -r port c key threads label; do
      for k in $KEYS; do
        echo "$label，私钥 $k："
        probe "$c" "$port" "PROBE_KEY=$home/$k" PROBE_WRONG_HOSTKEY
      done
    done <<EOF
$TARGETS
EOF
    export PROBE_PASSWORD
    while read -r c port label; do
      echo "$label，正确密码："
      PROBE_PASSWORD=$pw
      probe "$c" "$port" PROBE_PASSWORD
      echo "$label，错误密码："
      PROBE_PASSWORD=wrong-$pw
      probe "$c" "$port" PROBE_PASSWORD
    done <<EOF
ubuntu2404 22121 键盘交互（PAM，Ubuntu 24.04）
centos7 22151 键盘交互（PAM，CentOS 7）
EOF
    echo "私钥 + 键盘交互（AuthenticationMethods publickey,keyboard-interactive，Ubuntu 24.04），存了密码："
    PROBE_PASSWORD=$pw
    probe ubuntu2404 22122 "PROBE_KEY=$home/client_key" PROBE_PASSWORD
    echo "私钥 + 键盘交互，没存密码："
    probe ubuntu2404 22122 "PROBE_KEY=$home/client_key"
    while read -r port label; do
      echo "旧算法 $port（$label），密码，没开「允许旧加密算法」："
      probe ubuntu2004 "$port" PROBE_PASSWORD
      echo "旧算法 $port（$label），密码，开了「允许旧加密算法」："
      probe ubuntu2004 "$port" PROBE_PASSWORD PROBE_LEGACY=1
    done <<EOF
$LEGACY
EOF
    unset PROBE_PASSWORD
  } | tee "$logs/test-probe.log"

  echo "== 3. 三种 awk 截进程信息的结果对比（Debian 13）"
  docker cp "$dir/procs.awk" "$prefix-debian13:/tmp/procs.awk"
  docker exec "$prefix-debian13" sh -c '
    cd /tmp
    # 名字里带空格和括号的进程：awk 要用最后一个右括号定位
    cp /bin/sleep "/tmp/x) y (z"
    "/tmp/x) y (z" 300 &
    sleep 0.5
    cat /proc/[0-9]*/stat > stat.snap 2>/dev/null || true
    mawk -f procs.awk < stat.snap > out.mawk
    gawk -f procs.awk < stat.snap > out.gawk
    busybox awk -f procs.awk < stat.snap > out.busybox
    kill $! 2>/dev/null || true
    echo "进程数 $(wc -l < stat.snap)，mawk 输出 $(wc -l < out.mawk) 行"
    grep " x) y (z\$" out.mawk || echo "没截出带括号的进程名"
    cmp out.mawk out.gawk && cmp out.mawk out.busybox && echo "mawk、gawk、BusyBox awk 输出一致"
    mawk -W version 2>&1 | head -n1; gawk --version | head -n1; busybox | head -n1' 2>&1 | tee "$logs/test-awk.log"

  echo "== 4. 本机经网络连容器"
  forward_start
  while read -r port c key threads label; do
    export SSH_E2E_ADDR="127.0.0.1:$port" SSH_E2E_USER=tester SSH_E2E_KEY="$dir/$key"
    # 桌面端的 Ctrl-C 测试管的是我们的流量控制。CentOS 7、Alpine 自带的 yes 一行写一次，
    # 服务器拆成几十万个小包，Ctrl-C 后要 1–2 秒才停（第 5 步专门量），这里换成整块写的 yes | cat
    case $c in centos7 | alpine) EVERSHELL_YES_CMD='yes | cat' ;; *) EVERSHELL_YES_CMD=yes ;; esac
    export EVERSHELL_YES_CMD
    # shellcheck disable=SC2086
    cargo test -q -p ssh-core --test real_server -- $MAC_CORE_TESTS --test-threads="$threads" > "$logs/test-net-core-$port.log" 2>&1 < /dev/null || true
    record "$label 本机 ssh-core" "$logs/test-net-core-$port.log"
    # shellcheck disable=SC2086
    cargo test -q -p evershell-desktop --test session -- $MAC_DESKTOP_TESTS --test-threads="$threads" --nocapture > "$logs/test-net-desktop-$port.log" 2>&1 < /dev/null || true
    record "$label 本机桌面端" "$logs/test-net-desktop-$port.log"
    grep -h 'Ctrl-C 后' "$logs/test-net-desktop-$port.log" | head -n1
  done <<EOF
$TARGETS
EOF

  echo "== 5. Ctrl-C 后多久停下：容器里（不经转发）对比本机（经两层转发），yes 对比 yes | cat"
  {
    export EVERSHELL_YES_SECS=3 EVERSHELL_YES_CMD
    while read -r port c key threads label; do
      for EVERSHELL_YES_CMD in "yes" "yes | cat"; do
        line=$(in_container "$c" shell "SSH_E2E_ADDR=127.0.0.1:$port" SSH_E2E_USER=tester "SSH_E2E_KEY=$home/$key" \
          EVERSHELL_YES_SECS EVERSHELL_YES_CMD -- real_openssh_yes_then_ctrl_c --nocapture 2>&1 | grep '秒：期间' || echo 没跑完)
        echo "$label，容器里：$line"
        line=$(SSH_E2E_ADDR=127.0.0.1:$port SSH_E2E_USER=tester SSH_E2E_KEY=$dir/$key \
          cargo test -q -p ssh-core --test shell real_openssh_yes_then_ctrl_c -- --nocapture 2>&1 < /dev/null | grep '秒：期间' || echo 没跑完)
        echo "$label，本机经转发：$line"
      done
    done <<EOF
$TARGETS
EOF
  } | tee "$logs/test-ctrlc.log"
  printf '%s' "$summary" > "$logs/summary.txt"
  echo "汇总在 $logs/summary.txt"
}

down() {
  ids=$(docker ps -aq --filter "name=^$prefix-")
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker rm -f $ids > /dev/null
  docker volume rm "$prefix-bin" "$prefix-cargo" > /dev/null 2>&1 || true
  if [ "$1" = --images ]; then
    # shellcheck disable=SC2046
    docker rmi $(echo "$SERVERS" | awk '{print $2}') "$BUILD_IMAGE" > /dev/null 2>&1 || true
  fi
  for k in $KEYS wrong_host_key; do rm -f "$dir/$k" "$dir/$k.pub"; done
  rm -f "$dir/password"
  echo "已删除 $prefix- 开头的容器和卷${1:+，以及基础镜像}"
}

case "$1" in
  up) shift; up "$@" ;;
  test) run_tests ;;
  down) down "$2" ;;
  all) up && run_tests; down "$2" ;;
  *) usage ;;
esac
