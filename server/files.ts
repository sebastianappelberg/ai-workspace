// openat-style traversal keeps a concurrently replaced directory from redirecting a host file operation.
// Windows has no openat or O_NOFOLLOW, so Windows hosts use a Node version that
// rechecks every path component after opening instead.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { DomainError } from "./domain.ts";
const script = String.raw`import os,sys,json,stat,hashlib,uuid
request=json.load(sys.stdin)
def fail(message,status=400):
 print(json.dumps({'error':message,'status':status}));sys.exit(0)
path=request['path']
parts=path.split('/')
if not path or path.startswith('/') or any(p in ('','..','.','.git') for p in parts) or chr(92) in path or chr(0) in path: fail('Invalid session path',403)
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
const limit = 1_000_000;
type SessionFile = { path: string; content: string; version: string };
type Write = { content: string; version: string };
export function sessionFile(
  root: string,
  path: string,
  write?: Write,
  portable = process.platform === "win32",
): SessionFile {
  if (portable) return portableSessionFile(root, path, write);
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
  if (r.error || r.status !== 0) {
    const cause =
      (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
        ? "python3 is not installed on the workbench host"
        : (r.error?.message ?? r.stderr?.trim().split("\n").pop());
    throw new DomainError(
      `Secure session file operation failed${cause ? `: ${cause}` : ""}`,
      500,
    );
  }
  const result = JSON.parse(r.stdout);
  if (result.error) throw new DomainError(result.error, result.status);
  return result;
}
function portableSessionFile(
  root: string,
  path: string,
  write?: Write,
): SessionFile {
  const parts = path.split("/");
  if (
    !path ||
    path.startsWith("/") ||
    parts.some((p) => ["", "..", ".", ".git"].includes(p)) ||
    /[\\\0:]/.test(path)
  )
    throw new DomainError("Invalid session path", 403);
  const directories = parts
    .slice(0, -1)
    .map((_, i) => join(root, ...parts.slice(0, i + 1)));
  const file = join(root, ...parts);
  // Junctions and symlinks both report as symbolic links to lstat.
  const verify = (depth = directories.length) => {
    for (const directory of [root, ...directories.slice(0, depth)]) {
      const info = lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new DomainError("Session path is unavailable or unsafe", 403);
    }
  };
  const unsafe = (error: unknown): never => {
    if (error instanceof DomainError) throw error;
    throw new DomainError("Session path is unavailable or unsafe", 403);
  };
  try {
    verify(0);
    if (write)
      for (const [i, directory] of directories.entries()) {
        try {
          mkdirSync(directory, 0o755);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        verify(i + 1);
      }
    verify();
    let old: Buffer | undefined;
    let fd: number | undefined;
    try {
      fd = openSync(file, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (fd !== undefined)
      try {
        const info = fstatSync(fd, { bigint: true });
        const link = lstatSync(file, { bigint: true });
        verify();
        if (
          !info.isFile() ||
          info.nlink !== 1n ||
          link.isSymbolicLink() ||
          link.ino !== info.ino ||
          link.dev !== info.dev
        )
          throw new DomainError(
            "Expected an unlinked regular session file",
            403,
          );
        if (info.size > limit)
          throw new DomainError("File is too large for the editor", 400);
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        for (let n; length <= limit; length += n)
          if (!(n = readSync(fd, buffer, length, limit + 1 - length, null)))
            break;
        if (length > limit)
          throw new DomainError("File is too large for the editor", 400);
        old = buffer.subarray(0, length);
      } finally {
        closeSync(fd);
      }
    const version = old ? sha256(old) : "missing";
    let data: Buffer;
    if (!write) {
      if (!old) throw new DomainError("File not found", 404);
      data = old;
    } else {
      if (version !== write.version)
        throw new DomainError(
          "File changed since it was opened; reload before saving",
          409,
        );
      data = Buffer.from(write.content);
      if (data.length > limit || data.includes(0))
        throw new DomainError("Invalid editor content", 400);
      const temp = join(
        directories.at(-1) ?? root,
        `.workbench-${randomUUID()}`,
      );
      const out = openSync(temp, "wx", 0o644);
      try {
        for (let offset = 0; offset < data.length; )
          offset += writeSync(out, data, offset);
        fsyncSync(out);
      } finally {
        closeSync(out);
      }
      try {
        verify();
        renameSync(temp, file);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    }
    if (data.includes(0))
      throw new DomainError("Binary files cannot be edited", 400);
    return { path, content: data.toString("utf8"), version: sha256(data) };
  } catch (error) {
    return unsafe(error);
  }
}
function sha256(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}
