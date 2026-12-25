import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WebSocket } from "ws";
import type { Runtime } from "./runtime.ts";
import { redact } from "./domain.ts";
import { stopChild } from "./child-process.ts";
import { closeReason, terminalClose } from "../shared/terminal.ts";
// The PTY lives in the development container. Docker stdin transports resize and input messages.
const terminalScript = `import os,pty,sys,select,json,fcntl,termios,struct,signal
pid,fd=pty.fork()
if pid==0:
 os.environ['TERM']='xterm-256color'
 os.execl('/bin/bash','bash','--noprofile','--norc')
buf=b''
try:
 while True:
  ready,_,_=select.select([fd,sys.stdin.buffer],[],[])
  if fd in ready:
   try: data=os.read(fd,65536)
   except OSError: break
   if not data: break
   sys.stdout.buffer.write(data);sys.stdout.buffer.flush()
  if sys.stdin.buffer in ready:
   data=os.read(sys.stdin.fileno(),65536)
   if not data: break
   buf+=data
   while b'\\n' in buf:
    line,buf=buf.split(b'\\n',1)
    try:
     msg=json.loads(line)
     if 'input' in msg: os.write(fd,msg['input'].encode())
     if 'cols' in msg: fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',msg['rows'],msg['cols'],0,0))
    except Exception: pass
finally:
 try: os.killpg(pid,signal.SIGHUP)
 except ProcessLookupError: pass
`;
interface TerminalState {
  child: ChildProcessWithoutNullStreams;
  clients: Set<WebSocket>;
  output: string;
  /** Why the workbench is stopping the shell, when it is. */
  closing?: { code: number; reason: string };
}
/** Starts the shell process for a session's runtime container. */
type ShellCommand = (container: string) => [string, string[]];
const dockerShell: ShellCommand = (container) => [
  "docker",
  ["exec", "-i", container, "python3", "-u", "-c", terminalScript],
];
export class Terminals {
  private states = new Map<string, TerminalState>();
  private runtime: Pick<Runtime, "name" | "directory">;
  private shell: ShellCommand;
  constructor(
    runtime: Pick<Runtime, "name" | "directory">,
    shell = dockerShell,
  ) {
    this.runtime = runtime;
    this.shell = shell;
  }
  active(id: string) {
    return this.states.has(id);
  }
  attach(id: string, ws: WebSocket) {
    let s = this.states.get(id);
    if (!s) {
      const [file, args] = this.shell(this.runtime.name(id));
      const child = spawn(file, args, {
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      s = { child, clients: new Set(), output: "" };
      this.states.set(id, s);
      const state = s;
      const chunk = (v: Buffer) => {
        state.output = (state.output + v.toString()).slice(-100_000);
        for (const client of state.clients)
          if (client.readyState === 1) client.send(v);
      };
      child.stdout.on("data", chunk);
      child.stderr.on("data", chunk);
      child.on("error", (e) => chunk(Buffer.from(String(e))));
      child.on("close", (code, signal) => {
        // A shell that fails to start (a stopped container, a missing
        // python3) exits at once; the reason reaches the browser.
        const closing = state.closing ?? {
          code: terminalClose.exited,
          reason: `The shell exited (${signal ? `signal ${signal}` : `code ${code}`})`,
        };
        for (const client of state.clients)
          client.close(closing.code, closeReason(closing.reason));
        this.states.delete(id);
        try {
          const logs = resolve(this.runtime.directory(id), "logs");
          mkdirSync(logs, { recursive: true });
          writeFileSync(resolve(logs, "terminal.log"), redact(state.output));
        } catch (error) {
          console.error(`Terminal log: ${redact(String(error))}`);
        }
      });
    }
    ws.send(s.output);
    s.clients.add(ws);
    const state = s;
    ws.on("message", (data) => {
      try {
        const b = JSON.parse(data.toString());
        if (typeof b.input === "string" && b.input.length <= 16384)
          state.child.stdin.write(JSON.stringify({ input: b.input }) + "\n");
        else if (
          Number.isInteger(b.cols) &&
          Number.isInteger(b.rows) &&
          b.cols > 0 &&
          b.cols <= 500 &&
          b.rows > 0 &&
          b.rows <= 200
        )
          state.child.stdin.write(
            JSON.stringify({ cols: b.cols, rows: b.rows }) + "\n",
          );
      } catch {
        ws.close(1008);
      }
    });
    ws.on("close", () => state.clients.delete(ws));
  }
  async close(
    id: string,
    closing = {
      code: terminalClose.denied as number,
      reason: "Manual control was released",
    },
  ) {
    const s = this.states.get(id);
    if (!s) return;
    s.closing = closing;
    for (const client of s.clients) client.close(closing.code, closing.reason);
    const closed = new Promise<void>((done) => s.child.once("close", done));
    s.child.stdin.end();
    await stopChild(s.child, { graceMs: 2000 });
    await closed;
  }
  async stop() {
    for (const id of this.states.keys())
      await this.close(id, {
        code: terminalClose.unavailable,
        reason: "The worker is restarting",
      });
  }
}
