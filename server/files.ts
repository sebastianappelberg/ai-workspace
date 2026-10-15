// openat-style traversal keeps a concurrently replaced directory from redirecting a host file operation.
// Windows has no openat or O_NOFOLLOW, so Windows hosts run the same helper in
// Linux: in the session's runtime container, or a disposable container mounting
// only the checkout. Either reaches nothing the session cannot already reach.
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { DomainError } from "./domain.ts";
const script = String.raw`import os,sys,json,stat,hashlib,uuid
request=json.load(sys.stdin)
def fail(message,status=400):
 print(json.dumps({'error':message,'status':status}));sys.exit(0)
path=request['path']
parts=path.split('/')
# Case-insensitive, Windows trailing-dot/space and 8.3 aliases also reach .git.
def reserved(p): return p in ('','..','.') or p.rstrip('. ').lower()=='.git' or (p.lower().startswith('git~') and p[4:].isdigit())
if not path or path.startswith('/') or any(reserved(p) for p in parts) or chr(92) in path or chr(0) in path or (request.get('windows') and ':' in path): fail('Invalid session path',403)
flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
try: root=os.open(request['root'],flags)
except OSError: fail('Session path is unavailable or unsafe',403)
fd=root
try:
 for part in parts[:-1]:
  if request['operation']=='write':
   try: os.mkdir(part,0o755,dir_fd=fd)
   except FileExistsError: pass
  nextfd=os.open(part,flags,dir_fd=fd)
  if fd!=root: os.close(fd)
  fd=nextfd
 name=parts[-1]
 old=None
 try:
  filefd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
  try:
   info=os.fstat(filefd)
   if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1: fail('Expected an unlinked regular session file',403)
   if info.st_size>1000000: fail('File is too large for the editor')
   old=b''
   while len(old)<=1000000:
    chunk=os.read(filefd,min(65536,1000001-len(old)))
    if not chunk: break
    old+=chunk
   if len(old)>1000000: fail('File is too large for the editor')
  finally: os.close(filefd)
 except FileNotFoundError: pass
 version=hashlib.sha256(old).hexdigest() if old is not None else 'missing'
 if request['operation']=='read':
  if old is None: fail('File not found',404)
  data=old
 else:
  if version!=request['version']: fail('File changed since it was opened; reload before saving',409)
  data=request['content'].encode()
  if len(data)>1000000 or bytes([0]) in data: fail('Invalid editor content')
  temp='.workbench-'+str(uuid.uuid4())
  out=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o644,dir_fd=fd)
  try:
   remaining=memoryview(data)
   while remaining: remaining=remaining[os.write(out,remaining):]
   os.fsync(out)
  finally: os.close(out)
  os.rename(temp,name,src_dir_fd=fd,dst_dir_fd=fd)
 if bytes([0]) in data: fail('Binary files cannot be edited')
 print(json.dumps({'path':path,'content':data.decode('utf-8','replace'),'version':hashlib.sha256(data).hexdigest()}))
except OSError as error:
 fail('Session path is unavailable or unsafe',403)
finally:
 if fd!=root: os.close(fd)
 os.close(root)
`;
type SessionFile = { path: string; content: string; version: string };
export async function sessionFile(
  root: string,
  path: string,
  write?: { content: string; version: string },
  /** For hosts without openat (Windows): a python3 image, the runtime user
   * and the session's runtime container, used while it is running. */
  container?: { image: string; user: string; runtime?: string },
): Promise<SessionFile> {
  if (container) {
    // Docker Desktop can materialize a missing bind source as an empty
    // directory. Refuse it on the host before asking Docker to mount it.
    try {
      const info = lstatSync(root);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error();
    } catch {
      throw new DomainError("Session path is unavailable or unsafe", 403);
    }
  }
  const helper = ["-I", "-c", script];
  const input = JSON.stringify({
    root: container ? "/repo" : root,
    path,
    windows: !!container,
    operation: write ? "write" : "read",
    ...write,
  });
  let r;
  if (!container)
    r = await run("python3", helper, input, 10_000, {
      PATH: process.env.PATH,
    });
  else {
    // The running runtime already mounts the checkout at /repo and starts in
    // well under a second; a new container takes seconds.
    if (container.runtime)
      r = await run(
        "docker",
        [
          "exec",
          "-i",
          "--user",
          container.user,
          container.runtime,
          "python3",
          ...helper,
        ],
        input,
        60_000,
        process.env,
      );
    // Without a running runtime or python3 in its image, exec prints nothing.
    if (!r || (r.code !== 0 && !r.stdout))
      r = await run(
        "docker",
        [
          "run",
          "--rm",
          "-i",
          "--pull=never",
          "--network=none",
          "--log-driver=none",
          "--user",
          container.user,
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--pids-limit=16",
          "--memory=256m",
          "--read-only",
          "--mount",
          `type=bind,src=${root},dst=/repo`,
          "--entrypoint",
          "python3",
          container.image,
          ...helper,
        ],
        input,
        60_000,
        process.env,
      );
  }
  if (r.code !== 0) {
    const cause =
      r.error?.code === "ENOENT"
        ? `${container ? "docker" : "python3"} is not installed on the workbench host`
        : (r.error?.message ??
          r.stderr
            .trim()
            .split("\n")
            .filter((line) => line.trim() && !line.startsWith("Run 'docker"))
            .pop());
    throw new DomainError(
      `Secure session file operation failed${cause ? `: ${cause}` : ""}`,
      500,
    );
  }
  const result = JSON.parse(r.stdout);
  if (result.error) throw new DomainError(result.error, result.status);
  return result;
}
function run(
  executable: string,
  args: string[],
  input: string,
  timeout: number,
  env: NodeJS.ProcessEnv,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}> {
  return new Promise((done) => {
    const proc = spawn(executable, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      timeout,
    });
    const stdout: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let error: NodeJS.ErrnoException | undefined;
    proc.stdout.on("data", (data: Buffer) => {
      size += data.length;
      if (size > 8 * 1024 * 1024) proc.kill();
      else stdout.push(data);
    });
    proc.stderr.on("data", (data) => {
      stderr = (stderr + data).slice(-10_000);
    });
    proc.stdin.on("error", () => {});
    proc.on("error", (e) => (error = e));
    proc.on("close", (code) =>
      done({
        code: error ? null : code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr,
        error,
      }),
    );
    proc.stdin.end(input);
  });
}
