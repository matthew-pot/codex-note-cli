# Codex Note CLI: runs one program in a pseudo-terminal and passes bytes between it and the plugin.
#   stdin  -> the terminal (keys, pastes)          stdout <- the terminal (screen output)
#   fd 3   -> control, one JSON object per line: {"cols": C, "rows": R} resizes, {"signal": "INT"} signals
#   stderr <- status, one JSON object per line: {"pid": P} once started, {"exit": code} at the end, {"error": text}
# argv: rows cols cwd program [args...]. The environment is passed through unchanged.
import codecs, errno, json, os, sys

def status(obj):
    try:
        sys.stderr.write(json.dumps(obj) + "\n")
        sys.stderr.flush()
    except Exception:
        pass

def send_sig(pid, sig):
    # to the program's whole process group (it leads its own after pty.fork), never to our own group
    try:
        pgid = os.getpgid(pid)
        if pgid > 0 and pgid != os.getpgrp():
            os.killpg(pgid, sig)
        else:
            os.kill(pid, sig)
    except OSError:
        pass

def main():
    rows, cols, cwd, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], sys.argv[4:]
    if os.name == "nt":
        return run_windows(rows, cols, cwd, argv)
    import fcntl, pty, select, signal, struct, termios
    # asked before the terminal is made: started without a control pipe, the terminal itself would
    # get descriptor 3 and be mistaken for one
    has_ctl = fd_open(3)
    pid, fd = pty.fork()
    if pid == 0:
        try:
            # the control pipe is ours alone: the program and what it starts must not inherit it
            if has_ctl:
                os.close(3)
            os.chdir(cwd)
            os.execvp(argv[0], argv)
        except Exception as e:
            os.write(2, ("cannot start %s: %s\r\n" % (argv[0], e)).encode())
        os._exit(127)
    # Non-blocking: a large paste must not block us in write() while the program, itself blocked
    # writing its screen, waits for us to read (a deadlock). Input waits in in_buf until it fits.
    os.set_blocking(fd, False)
    def resize(r, c):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    resize(rows, cols)
    status({"pid": pid})
    ctl = os.fdopen(3, "rb", buffering=0) if has_ctl else None
    sources = [0, fd] + ([ctl.fileno()] if ctl else [])
    in_buf = bytearray()
    stdin_eof = False
    buf = b""
    out = sys.stdout.buffer
    code = None
    while True:
        # stop reading stdin while 64 KB are waiting, so the plugin's writes back up instead of our memory
        rlist = [s for s in sources if not (s == 0 and len(in_buf) >= 65536)]
        wlist = [fd] if in_buf else []
        try:
            ready, wready, _ = select.select(rlist, wlist, [], 0.5)
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                data = None
            except OSError:
                data = b""
            if data == b"":
                break
            if data:
                out.write(data)
                out.flush()
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                # the plugin went away: end the program, once what it had sent is delivered
                sources.remove(0)
                stdin_eof = True
                if not in_buf:
                    send_sig(pid, signal.SIGHUP)
            else:
                in_buf.extend(data)
        if fd in wready and in_buf:
            try:
                written = os.write(fd, in_buf)
                if written > 0:
                    del in_buf[:written]
            except BlockingIOError:
                pass
            except OSError as e:
                if e.errno not in (errno.EAGAIN, errno.EINTR):
                    in_buf.clear()
            if stdin_eof and not in_buf:
                send_sig(pid, signal.SIGHUP)
        if ctl and ctl.fileno() in ready:
            chunk = os.read(ctl.fileno(), 4096)
            if not chunk:
                sources.remove(ctl.fileno())
                ctl = None
            else:
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if "cols" in msg and "rows" in msg:
                        resize(max(1, int(msg["rows"])), max(1, int(msg["cols"])))
                    if msg.get("signal") in ("INT", "TERM", "HUP", "KILL"):
                        send_sig(pid, getattr(signal, "SIG" + msg["signal"]))
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            code = os.waitstatus_to_exitcode(st)
            # drain what is left on the screen
            try:
                while select.select([fd], [], [], 0.05)[0]:
                    data = os.read(fd, 65536)
                    if not data:
                        break
                    out.write(data)
                out.flush()
            except OSError:
                pass
            break
    if code is None:
        _, st = os.waitpid(pid, 0)
        code = os.waitstatus_to_exitcode(st)
    status({"exit": code})

def fd_open(n):
    try:
        os.fstat(n)
        return True
    except OSError:
        return False

def run_windows(rows, cols, cwd, argv):
    # Windows has no pty module; pywinpty (pip install pywinpty) gives a ConPTY
    try:
        from winpty import PtyProcess
    except ImportError:
        status({"error": "pywinpty"})
        return
    import subprocess, threading
    proc = PtyProcess.spawn(subprocess.list2cmdline(argv), cwd=cwd, dimensions=(rows, cols))
    status({"pid": proc.pid})
    out = sys.stdout.buffer
    def pump_in():
        # incremental: a character split across two reads must not become two replacement marks
        dec = codecs.getincrementaldecoder("utf-8")("replace")
        while True:
            data = sys.stdin.buffer.read1(65536)
            if not data:
                tail = dec.decode(b"", final=True)
                if tail:
                    proc.write(tail)
                proc.terminate(force=True)
                return
            text = dec.decode(data, final=False)
            if text:
                proc.write(text)
    def pump_ctl():
        if not fd_open(3):
            return
        for line in os.fdopen(3, "rb"):
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if "cols" in msg and "rows" in msg:
                proc.setwinsize(int(msg["rows"]), int(msg["cols"]))
            if msg.get("signal"):
                proc.terminate(force=msg["signal"] == "KILL")
    threading.Thread(target=pump_in, daemon=True).start()
    threading.Thread(target=pump_ctl, daemon=True).start()
    while True:
        try:
            data = proc.read(65536)
        except EOFError:
            break
        if data:
            out.write(data.encode("utf-8"))
            out.flush()
    proc.wait()
    status({"exit": proc.exitstatus if proc.exitstatus is not None else 0})

main()
