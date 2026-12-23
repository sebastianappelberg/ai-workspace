// openat-style traversal keeps a concurrently replaced directory from redirecting a host file operation.
// Windows has no openat or O_NOFOLLOW, so Windows hosts run the same helper in
// Linux: in the session's runtime container, or a disposable container mounting
// only the checkout. Either reaches nothing the session cannot already reach.
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { DomainError } from "./domain.ts";
import type { CodeQuery, CodeResult } from "./protocol.ts";
// The same descriptor-relative boundary as the editor, with bounded read-only
// ranges and discovery. No pathname is opened through a followed symlink.
export const codeScript = String.raw`import os,sys,json,stat,hashlib,time,resource
# Darwin maps shared libraries into an address space already larger than
# this cap. Only Darwin needs a separate bound on directory discovery.
darwin=sys.platform=='darwin'
if not darwin:
 resource.setrlimit(resource.RLIMIT_AS,(256*1024*1024,256*1024*1024))
r=json.load(sys.stdin); q=r['inspection']; started=time.monotonic()
def fail(message,status=400):
 print(json.dumps({'error':message,'status':status}));sys.exit(0)
def parts(path):
 p=path.split('/') if path else []
 if path.startswith('/') or chr(92) in path or chr(0) in path or any(x in ('','.','..') or x.rstrip('. ').lower()=='.git' or (x.lower().startswith('git~') and x[4:].isdigit()) or ':' in x for x in p): raise ValueError('Invalid session path')
 return p
flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
try: root=os.open(r['root'],flags)
except OSError: fail('Source unavailable',409)
def directory(path):
 fd=os.dup(root)
 try:
  for name in parts(path):
   nxt=os.open(name,flags,dir_fd=fd);os.close(fd);fd=nxt
  return fd
 except: os.close(fd);raise
def read(path,offset=0,limit=8000):
 p=parts(path)
 if not p: fail('Expected a file',400)
 parent=directory('/'.join(p[:-1]))
 try: fd=os.open(p[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent)
 finally: os.close(parent)
 try:
  before=os.fstat(fd)
  if not stat.S_ISREG(before.st_mode) or before.st_nlink!=1: raise OSError('Expected a regular unlinked source file')
  signature=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
  version=hashlib.sha256(str(signature(before)).encode()).hexdigest()
  if before.st_size<=1000000:
   whole=os.pread(fd,1000001,0);version=hashlib.sha256(whole).hexdigest(); data=whole[offset:offset+limit]
  else: data=os.pread(fd,limit,offset)
  if signature(before)!=signature(os.fstat(fd)): fail('source_changed: file changed during read',409)
  return data,version,before.st_size
 finally: os.close(fd)
def emit(value):
 print(json.dumps(value,ensure_ascii=False))
def timed():
 if time.monotonic()-started>4: fail('Read time budget exceeded; narrow the source path',429)
try:
 action=q['action']; path=q.get('path',''); parts(path)
 if action=='read':
  data,version,size=read(path,q.get('offset',0),q.get('limitBytes',8000))
  if q.get('expectedVersion') and q['expectedVersion']!=version: fail('source_changed: reload the file',409)
  binary=bytes([0]) in data
  value={'path':path,'fileVersion':version,'rangeHash':hashlib.sha256(data).hexdigest(),'byteSize':size,'offset':q.get('offset',0),'eof':q.get('offset',0)+len(data)>=size,'binary':binary}
  if not binary: value['content']=data.decode('utf-8','replace')
  if not value['eof']:value['nextOffset']=q.get('offset',0)+len(data)
  emit(value)
 else:
  allowed=q.get('files'); selected=set(allowed) if allowed is not None else None
  # Charge for both the path and Python object overhead. Share the budget
  # across directories so a recursive ignored-file search stays bounded.
  remaining=128*1024*1024
  def bounded_names(fd,path):
   global remaining
   with os.scandir(fd) as entries:
    for entry in entries:
     timed()
     remaining-=256+4*(len(path)+len(entry.name))
     if remaining<0:fail('Source listing budget exceeded; narrow the source path',429)
     yield entry.name
  def entries(path):
   fd=directory(path)
   try:
    names=bounded_names(fd,path) if darwin else os.listdir(fd)
    for name in sorted(names):
     timed()
     if name.rstrip('. ').lower()=='.git' or (name.lower().startswith('git~') and name[4:].isdigit()): continue
     full=(path+'/' if path else '')+name
     try: info=os.stat(name,dir_fd=fd,follow_symlinks=False)
     except OSError:continue
     if selected is not None and full not in selected and not any(x.startswith(full+'/') for x in selected):continue
     kind='directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) and info.st_nlink==1 else 'link' if stat.S_ISLNK(info.st_mode) else 'other'
     yield {'path':full,'type':kind,'byteSize':info.st_size}
   finally:os.close(fd)
  position=q.get('position',{})
  if action=='tree':
   items=[];last=position.get('path','');more=False
   for entry in entries(path):
    if entry['path']<=last:continue
    if len(items)>=q.get('limit',200) or len(json.dumps(items,ensure_ascii=False).encode())+len(json.dumps(entry).encode())>48000:more=True;break
    items.append(entry)
   emit({'entries':items,'complete':not more,**({'position':{'path':items[-1]['path']}} if more and items else {})})
  else:
   skipped=0
   def files(path):
    global skipped
    for e in entries(path):
     try:parts(e['path'])
     except ValueError:skipped+=1;continue
     if e['type']=='directory':yield from files(e['path'])
     elif e['type']=='file':yield e['path']
   single=False
   if path:
    p=parts(path);parent=directory('/'.join(p[:-1]))
    try:single=stat.S_ISREG(os.stat(p[-1],dir_fd=parent,follow_symlinks=False).st_mode)
    finally:os.close(parent)
   paths=([path] if selected is None or path in selected else []) if single else sorted(selected) if selected is not None else sorted(files(path))
   timed()
   matches=[];scanned=0;last=position.get('path','');startline=position.get('line',0);more=None
   needle=q['query'] if q.get('caseSensitive',True) else q['query'].lower()
   for full in paths:
    timed()
    if full<last or (path and not (full==path or full.startswith(path+'/'))):continue
    try:data,version,size=read(full,0,1000001)
    except (OSError,ValueError):skipped+=1;continue
    if size>1000000 or bytes([0]) in data:skipped+=1;continue
    if scanned+len(data)>4000000:more={'path':full,'line':0};break
    scanned+=len(data)
    for line,text in enumerate(data.decode('utf-8','replace').splitlines(),1):
     if full==last and line<=startline:continue
     if needle in (text if q.get('caseSensitive',True) else text.lower()):
      if len(matches)>=min(q.get('limit',50),50) or len(json.dumps(matches,ensure_ascii=False).encode())>36000:more={'path':full,'line':line-1};break
      matches.append({'path':full,'line':line,'text':text[:500],'fileVersion':version,'truncated':len(text)>500})
    if more:break
   emit({'matches':matches,'skipped':skipped,'complete':more is None,**({'position':more} if more else {})})
except (OSError,ValueError):fail('Session source path is unavailable or unsafe',403)
finally:os.close(root)
`;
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
  inspection?: CodeQuery & {
    files?: string[];
    position?: { path?: string; line?: number };
  },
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
  const helper = ["-I", "-c", inspection ? codeScript : script];
  const input = JSON.stringify({
    root: container ? "/repo" : root,
    path,
    windows: !!container,
    operation: write ? "write" : "read",
    ...write,
    ...(inspection && { inspection }),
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
          `type=bind,src=${root},dst=/repo${inspection ? ",readonly" : ""}`,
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
export async function sessionCode(
  root: string,
  inspection: CodeQuery & {
    files?: string[];
    position?: { path?: string; line?: number };
  },
  container?: { image: string; user: string; runtime?: string },
): Promise<CodeResult> {
  return (await sessionFile(
    root,
    "",
    undefined,
    container,
    inspection,
  )) as unknown as CodeResult;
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
