#!/usr/bin/env python3
"""
录 AI 标签页状态机（packages/ui/src/core/ai-shell.ts）的样例：在本机起真的交互 shell，
照 ai-shell.ts 的流程发探测行、安装行和几条命令，把 pty 吐出的原始字节录成 JSON。

重录（在仓库根目录）：
    python3 packages/ui/src/core/__fixtures__/ai-shell/record.py

只用 macOS 自带的 shell：/bin/bash（3.2，没有 PS0）、/bin/zsh、/bin/dash、/bin/ksh（这两个装不了钩子，走逐条标记）、
/bin/tcsh（不装钩子，退出码用 $status）。逐条标记的几个 shell 另录一段「命令运行中按 Ctrl+C」：它们会连同后面那句
printf 一起丢掉，结束标记不再来。环境用 env -i 清空，HOME 指到临时目录、提示符写死，
免得把本机用户名、主机名、路径录进去；录完脚本会检查一遍，有就报错不写文件。

探测行、安装行、逐条标记的写法要和 ai-shell.ts 一字不差：ai-shell.test.ts 会核对状态机实际发出的字节
和这里录的是否一致，不一致就说明那边改了写法，要重录。
"""
import base64
import fcntl
import getpass
import json
import os
import pty
import re
import select
import shutil
import socket
import struct
import sys
import tempfile
import termios
import time

TOKEN = "0123456789abcdef"
COLS, ROWS = 80, 24
HERE = os.path.dirname(os.path.abspath(__file__))


def probe_line(token):
    return " printf '\\033]7797;%s;S;%%s\\007' \"$SHELL\"\r" % token


def install_line(token):
    p = "printf '\\033]7797;%s;P;%%s\\007' \"$r\"" % token
    return (
        ' if [ -n "$BASH_VERSION" ]; then'
        " __es_p() { local r=$?; %s; return $r; };" % p
        + ' PROMPT_COMMAND="__es_p${PROMPT_COMMAND:+;$PROMPT_COMMAND}";'
        + " case $BASH_VERSION in [123].*|4.[0123].*) ;; *) PS0=\"${PS0-}\"'\\e]7797;%s;C\\a';; esac;" % token
        + ' elif [ -n "$ZSH_VERSION" ]; then'
        + " __es_p() { local r=$?; %s; return $r; };" % p
        + " __es_c() { printf '\\033]7797;%s;C\\007'; };" % token
        + " eval 'precmd_functions=(__es_p $precmd_functions); preexec_functions+=(__es_c)';"
        + " else printf '\\033]7797;%s;N\\007'; fi\r" % token
    )


def marker_tail(token, status_var):
    var = "$status" if status_var == "status" else '"$?"'
    return "printf '\\033]7797;%s;D;%%s\\007' %s" % (token, var)


def hook_command(command):
    """钩子模式下真正敲进去的字（和 ai-shell.ts 的 hookGroupInput 一致）：多行命令包进 { … }"""
    if "\n" not in command:
        return command + "\r"
    return "{ " + command.replace("\n", "\r") + "\r}\r"


def marker_command(command, token, status_var):
    """逐条标记模式下真正敲进去的字（和 ai-shell.ts 的 markerInput 一致）"""
    tail = marker_tail(token, status_var)
    lines = command.split("\n")
    if len(lines) > 1 or "#" in command:
        return "\r".join(lines) + "\r" + tail + "\r"
    body = re.sub(r"[\s;]+$", "", command)
    sep = " " if re.search(r"(^|[^&])&$", body) else "; "
    return body + sep + tail + "\r"


MARK = re.compile(rb"\x1b\]7797;" + TOKEN.encode() + rb";([A-Z])(?:;([^\x07]*))?\x07")


class Session:
    def __init__(self, argv, env, cwd):
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(cwd)
            os.execve(argv[0], argv, env)
        self.pid, self.fd = pid, fd
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        self.events = []

    def send(self, text, step, command=None):
        ev = {"in": text, "step": step}
        if command is not None:
            ev["command"] = command
        self.events.append(ev)
        os.write(self.fd, text.encode())

    def read_until(self, done, max_s, quiet_after=0.3):
        """读到 done(收到的字节) 为真后再等 quiet_after 秒安静；最多 max_s 秒。返回收到的字节"""
        got = b""
        start = time.time()
        hit_at = None
        last = time.time()
        while True:
            now = time.time()
            if now - start > max_s:
                break
            if hit_at is not None and now - last > quiet_after:
                break
            r, _, _ = select.select([self.fd], [], [], 0.05)
            if not r:
                continue
            try:
                chunk = os.read(self.fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            got += chunk
            last = time.time()
            self.events.append({"out": base64.b64encode(chunk).decode()})
            if hit_at is None and done(got):
                hit_at = last
        return got

    def quiet(self, quiet_s=0.4, max_s=5.0):
        got = b""
        start = time.time()
        last = None
        while time.time() - start < max_s:
            if last is not None and time.time() - last > quiet_s:
                break
            r, _, _ = select.select([self.fd], [], [], 0.05)
            if not r:
                continue
            chunk = os.read(self.fd, 4096)
            if not chunk:
                break
            got += chunk
            last = time.time()
            self.events.append({"out": base64.b64encode(chunk).decode()})
        return got

    def close(self):
        try:
            os.kill(self.pid, 9)
        except OSError:
            pass
        os.waitpid(self.pid, 0)


def events_of(got):
    return [(m.group(1).decode(), (m.group(2) or b"").decode()) for m in MARK.finditer(got)]


def has_event(names):
    return lambda got: any(e in names for e, _ in events_of(got))


def record(name, argv, env, rc, commands, cwd):
    s = Session(argv, env, cwd)
    try:
        s.quiet()
        s.send(probe_line(TOKEN), "probe")
        got = s.read_until(has_event({"S"}), 3)
        shell = next((p for e, p in events_of(got) if e == "S"), None)
        if shell is None:
            raise SystemExit("%s：探测行没有回应" % name)
        base = os.path.basename(shell)
        if base in ("fish", "csh", "tcsh"):
            mode, status_var = "marker", "status"
        else:
            s.send(install_line(TOKEN), "install")
            got = s.read_until(has_event({"P", "N"}), 3)
            evs = [e for e, _ in events_of(got)]
            if "P" in evs:
                mode, status_var = "hook", None
            elif "N" in evs:
                mode, status_var = "marker", "?"
            else:
                raise SystemExit("%s：安装行没有回应" % name)
        for cmd in commands:
            # (命令, 按键)：命令跑起来 1 秒后由 AI 发一个按键（send_input），再录 2 秒
            key = None
            if isinstance(cmd, tuple):
                cmd, key = cmd
            if mode == "hook":
                s.send(hook_command(cmd), "run", cmd)
                done = has_event({"P"})
            else:
                s.send(marker_command(cmd, TOKEN, status_var), "run", cmd)
                done = has_event({"D"})
            if key is None:
                s.read_until(done, 10)
            else:
                s.read_until(lambda got: False, 1)
                s.send(key, "key")
                s.read_until(done, 2)
    finally:
        s.close()
    return {
        "name": name,
        "shell": argv[0],
        "rc": rc,
        "mode": mode,
        "cols": COLS,
        "rows": ROWS,
        "token": TOKEN,
        "events": s.events,
    }


COMMON = ["false", 'echo "$__seen $?"', "printf abc", "echo " + "x" * 100, "seq 1 300"]
SH_LOOP = 'for i in 1 2 3\ndo\n  echo "line $i"\ndone'
# 两行各是一条命令：第一行跑完不能就当成结束
TWO_LINES = "sleep 1\necho two"
# 运行中按 Ctrl+C
CTRL_C = ("sleep 30", "\x03")


def main():
    home = tempfile.mkdtemp(prefix="es-")
    base_env = {
        "HOME": home,
        "PATH": "/usr/bin:/bin",
        "TERM": "xterm-256color",
        "LANG": "en_US.UTF-8",
        "BASH_SILENCE_DEPRECATION_WARNING": "1",
    }
    shells = []
    # bash 3.2：带一个以分号结尾、自己保存 $? 的 PROMPT_COMMAND，提示符里显示 $?，验证钩子不破坏它们
    bashrc = os.path.join(home, "bashrc")
    with open(bashrc, "w") as f:
        f.write("PS1='[$?] $ '\nPROMPT_COMMAND='__seen=$?; (exit $__seen);'\n")
    shells.append(("bash-3.2", ["/bin/bash", "--noprofile", "--rcfile", bashrc, "-i"], {"SHELL": "/bin/bash"},
                   "PS1='[$?] $ '; PROMPT_COMMAND='__seen=$?; (exit $__seen);'", COMMON + [SH_LOOP, TWO_LINES]))
    # zsh：已有一个 precmd 函数（记下 $?），提示符里显示 %?
    zdot = os.path.join(home, "zdot")
    os.mkdir(zdot)
    with open(os.path.join(zdot, ".zshrc"), "w") as f:
        f.write("PS1='[%?] %# '\n__old() { __seen=$?; }\nprecmd_functions=(__old)\n")
    shells.append(("zsh", ["/bin/zsh", "-i"], {"SHELL": "/bin/zsh", "ZDOTDIR": zdot},
                   "PS1='[%?] %# '; __old() { __seen=$?; }; precmd_functions=(__old)", COMMON + [SH_LOOP, TWO_LINES]))
    # dash：装不了钩子（回 N），逐条标记、$?
    shells.append(("dash", ["/bin/dash", "-i"], {"SHELL": "/bin/dash", "PS1": "$ "}, "PS1='$ '",
                   ["false", "echo $?", "printf abc", "seq 1 300", SH_LOOP, CTRL_C, "echo after"]))
    # ksh（ksh93）：同 dash；按 Ctrl+C 后新提示符接在 ^C 后面，不换行
    shells.append(("ksh", ["/bin/ksh", "-i"], {"SHELL": "/bin/ksh", "PS1": "$ "}, "PS1='$ '",
                   ["false", "printf abc", SH_LOOP, CTRL_C, "echo after"]))
    # tcsh：不装钩子，逐条标记、$status
    with open(os.path.join(home, ".tcshrc"), "w") as f:
        f.write("set prompt='$ '\n")
    shells.append(("tcsh", ["/bin/tcsh"], {"SHELL": "/bin/tcsh"}, "set prompt='$ '",
                   ["false", "echo $status", "printf abc", 'foreach i (1 2 3)\necho "line $i"\nend', CTRL_C, "echo after"]))

    private = [getpass.getuser(), socket.gethostname().split(".")[0], os.path.expanduser("~"), home]
    try:
        for name, argv, extra, rc, commands in shells:
            env = dict(base_env, **extra)
            data = record(name, argv, env, rc, commands, home)
            raw = b"".join(base64.b64decode(e["out"]) for e in data["events"] if "out" in e)
            text = raw.decode("utf-8", "replace") + "".join(e.get("in", "") for e in data["events"])
            leaks = [p for p in private if p and p in text]
            if leaks:
                raise SystemExit("%s：样例里有本机信息 %r，没有写文件" % (name, leaks))
            path = os.path.join(HERE, name + ".json")
            with open(path, "w") as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
                f.write("\n")
            print("已录 %s（%s 模式，%d 个事件）" % (path, data["mode"], len(data["events"])))
    finally:
        shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
