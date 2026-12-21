"""Keep gdbserver alive long enough to undo breakpoints if GDB is killed."""

import re
import subprocess
import sys
import threading

server = subprocess.Popen(
    ["/usr/bin/sudo", "-n", "/usr/bin/gdbserver", "--once", "--attach", "-", str(int(sys.argv[1]))],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
)


def replies():
    # Drain cleanup replies even after GDB has closed its end of the pipe.
    while data := server.stdout.read1():
        try:
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        except BrokenPipeError:
            continue


threading.Thread(target=replies, daemon=True).start()
points = set()
tail = b""
try:
    while data := sys.stdin.buffer.read1():
        server.stdin.write(data)
        server.stdin.flush()
        # GDB remote Z0/z0 insert/remove packets can span pipe reads.
        tail += data
        for op, point in re.findall(rb"\$([Zz])(0,[0-9a-f]+,[0-9a-f]+)[;#]", tail):
            (points.add if op == b"Z" else points.discard)(point)
        tail = tail.rsplit(b"#", 1)[-1][-128:]

    # Normal detach already removed these. EOF alone can leave trap instructions.
    for point in points:
        packet = b"z" + point
        server.stdin.write(b"$%s#%02x" % (packet, sum(packet) % 256))
    server.stdin.close()
except BrokenPipeError:
    pass  # gdbserver already detached.
server.wait()
