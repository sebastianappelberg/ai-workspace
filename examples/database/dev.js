// Polling also observes atomic saves on Docker Desktop bind mounts, where
// kernel file-change notifications may never reach node --watch.
import { spawn } from 'node:child_process';
import { watchFile, unwatchFile } from 'node:fs';
import { fileURLToPath } from 'node:url';
const source = fileURLToPath(new URL('server.js', import.meta.url));
let child, stopping = false, revision = 0;
function start() {
  const started = revision;
  child = spawn(process.execPath, [source], { stdio: 'inherit' });
  child.once('error', error => { console.error(error); });
  child.once('exit', code => {
    child = undefined;
    if (!stopping && revision !== started) start();
    else if (stopping) process.exitCode = code === 0 || code === null ? 0 : code;
  });
}
watchFile(source, { interval: 200 }, () => {
  revision++;
  if (child) child.kill('SIGTERM');
  else start();
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  stopping = true;
  unwatchFile(source);
  child?.kill('SIGTERM');
});
start();
