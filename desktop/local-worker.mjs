import { startLocalRuntime } from './local-runtime.mjs';
let runtime, starting, stopping = false;
const send = message => { if (process.connected) process.send(message); };
async function stop() {
  if (stopping) return; stopping = true;
  try { await starting; await runtime?.dispose(); process.exit(0); }
  catch { process.exit(1); }
}
process.on('message', message => {
  if (message?.action === 'start' && !starting && !stopping) {
    starting = startLocalRuntime({ resourcesRoot: message.resourcesRoot, dataRoot: message.dataRoot,
      onProgress: text => send({ type: 'progress', text }) }).then(value => {
      runtime = value; send({ type: 'ready', serverUrl: value.serverUrl, firstStart: value.firstStart, credentialsFile: value.credentialsFile });
    }).catch(error => { send({ type: 'failure', code: /^local_[a-z_]+$/.test(error.message) ? error.message : 'local_start_failed' }); });
  }
  if (message?.action === 'stop') void stop();
});
// Electron exit/crash disconnects IPC: close this edition's backend and PostgreSQL.
process.once('disconnect', () => { void stop(); });
