// openat-style traversal keeps a concurrently replaced directory from redirecting a host file operation.
import { spawnSync } from "node:child_process";
import { DomainError } from "./domain.ts";
const script = String.raw`import os,sys,json,stat,hashlib,uuid
request=json.load(sys.stdin)
def fail(message,status=400):
 print(json.dumps({'error':message,'status':status}));sys.exit(0)
path=request['path']
parts=path.split('/')
if not path or path.startswith('/') or any(p in ('','..','.','.git') for p in parts) or chr(92) in path or chr(0) in path: fail('Invalid session path',403)
flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
root=os.open(request['root'],flags)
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
export function sessionFile(
  root: string,
  path: string,
  write?: { content: string; version: string },
): { path: string; content: string; version: string } {
  const r = spawnSync("python3", ["-I", "-c", script], {
    input: JSON.stringify({
      root,
      path,
      operation: write ? "write" : "read",
      ...write,
    }),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 10_000,
    env: { PATH: process.env.PATH },
  });
  if (r.error || r.status !== 0)
    throw new DomainError("Secure session file operation failed", 500);
  const result = JSON.parse(r.stdout);
  if (result.error) throw new DomainError(result.error, result.status);
  return result;
}
