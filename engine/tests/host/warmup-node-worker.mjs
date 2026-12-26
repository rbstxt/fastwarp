//# allFunctionsCalledOnLoad
// node:worker_threads speaks through parentPort, browser Workers through globalThis. The host test
// uses this shim so that the unmodified browser worker module runs in both.
import {parentPort} from 'node:worker_threads';

globalThis.postMessage = message => parentPort.postMessage(message);
parentPort.on('message', data => {
    if (typeof globalThis.onmessage === 'function') globalThis.onmessage({data});
});
await import('../../web/host/warmup-worker.js');
