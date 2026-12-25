import {createHash} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, join} from 'node:path';
import {brotliCompressSync, constants} from 'node:zlib';

const contentTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.ttf': 'font/ttf',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.wasm': 'application/wasm',
    '.json': 'application/json; charset=utf-8',
};
const compressible = new Set(['.html', '.js', '.css', '.svg', '.ttf', '.wasm', '.json']);

function parseHeaders(source) {
    const rules = [];
    for (const line of source.split(/\r?\n/)) {
        const value = line.trim();
        if (!value || value.startsWith('#')) continue;
        if (value.startsWith('/')) {
            const pattern = value.split('*').map(RegExp.escape).join('.*');
            rules.push({matches: new RegExp(`^${pattern}$`), fields: []});
        } else if (value.startsWith('! ')) {
            rules.at(-1).fields.push([value.slice(2).toLowerCase(), null]);
        } else {
            const separator = value.indexOf(':');
            rules.at(-1).fields.push([value.slice(0, separator).toLowerCase(), value.slice(separator + 1).trim()]);
        }
    }
    return rules;
}

// Build the Brotli variants before launching Chromium so compression work
// does not compete with the pages. The legacy .wasm.gz stays opaque.
async function loadFiles(directory, rules, files = new Map(), prefix = '/') {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
        const filename = join(directory, entry.name);
        const pathname = prefix + entry.name;
        if (entry.isDirectory()) {
            await loadFiles(filename, rules, files, pathname + '/');
        } else if (entry.isFile() && !entry.name.startsWith('_')) {
            const extension = extname(entry.name);
            const raw = await readFile(filename);
            const br = compressible.has(extension)
                ? brotliCompressSync(raw, {params: {[constants.BROTLI_PARAM_QUALITY]: 3}})
                : null;
            const headers = {
                'content-type': contentTypes[extension] || 'application/octet-stream',
                'cache-control': 'public, max-age=0, must-revalidate',
            };
            for (const {matches, fields} of rules) {
                if (!matches.test(pathname)) continue;
                for (const [name, value] of fields) {
                    if (value === null) delete headers[name];
                    else headers[name] = value;
                }
            }
            if (br) headers.vary = 'Accept-Encoding';
            files.set(pathname, {raw, br, headers, digest: createHash('sha256').update(raw).digest('hex')});
        }
    }
    return files;
}

export async function serveDist(directory) {
    const rules = parseHeaders(await readFile(join(directory, '_headers'), 'utf8'));
    const files = await loadFiles(directory, rules);
    const server = createServer((request, response) => {
        const {pathname} = new URL(request.url, 'http://localhost');
        let file = files.get(pathname === '/' ? '/index.html' : pathname) || files.get(pathname + '.html');
        // Cloudflare Pages' SPA fallback (`not_found_handling` in wrangler.jsonc):
        // extension-less routes such as `/60917032` and `/60917032/editor` serve the
        // root index.html, while a missing asset path stays a 404.
        if (!file && !/\.[a-z0-9]+$/i.test(pathname)) file = files.get('/index.html');
        if (!file) {
            response.writeHead(404).end();
            return;
        }
        const br = file.br && /\bbr\b/.test(request.headers['accept-encoding'] || '');
        const body = br ? file.br : file.raw;
        const headers = {...file.headers, etag: `"${file.digest}-${br ? 'br' : 'raw'}"`};
        if (br) headers['content-encoding'] = 'br';
        if (request.headers['if-none-match'] === headers.etag) {
            response.writeHead(304, headers).end();
        } else {
            response.writeHead(200, {...headers, 'content-length': body.length});
            response.end(request.method === 'HEAD' ? undefined : body);
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, 'localhost', resolve);
    });
    return {
        origin: `http://localhost:${server.address().port}`,
        close: () => new Promise(resolve => server.close(resolve)),
    };
}
