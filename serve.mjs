import {createServer, request} from 'node:http';
import {serveDist} from './startup-server.mjs';
const {origin} = await serveDist(process.argv[2]), {port} = new URL(origin);
// A fixed port in front of the one that the server picks.
createServer((q, a) => { q.pipe(request({host: 'localhost', port, path: q.url, method: q.method, headers: q.headers}, r => { a.writeHead(r.statusCode, r.headers); r.pipe(a); })); }).listen(+process.env.PORT);
