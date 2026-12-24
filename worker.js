// SPDX-License-Identifier: GPL-3.0-only
const RETRY_PREFIX = '/fastwarp-asset-retry/';
const RETRY_TARGET_RE = /^\/(?:[0-9A-Za-z_-][0-9A-Za-z._-]*\/)*[0-9A-Za-z_-][0-9A-Za-z._-]*\.(?:js|css|wasm(?:\.gz)?|png|svg|gif|mp3|wav|woff2?|pack)$/i;

function isAssetPath(pathname) {
    const name = pathname.split('/').pop() || '';
    return name.includes('.');
}

function notFound() {
    return new Response('Not found\n', {
        status: 404,
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        },
    });
}

function retryTargetPath(pathname) {
    if (!pathname.startsWith(RETRY_PREFIX)) return null;
    const rest = pathname.slice(RETRY_PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash < 1) return null;
    const target = rest.slice(slash);
    return RETRY_TARGET_RE.test(target) ? target : null;
}

function looksLikeHtml(bytes) {
    const prefix = new TextDecoder().decode(bytes.slice(0, 256)).trimStart().toLowerCase();
    return prefix.startsWith('<!doctype html') || prefix.startsWith('<html');
}

function validAssetStart(pathname, bytes) {
    if (!bytes || bytes.byteLength === 0 || looksLikeHtml(bytes)) return false;
    if (/\.wasm$/i.test(pathname)) {
        return bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d;
    }
    if (/\.wasm\.gz$/i.test(pathname)) return bytes[0] === 0x1f && bytes[1] === 0x8b;
    return true;
}

function streamWithInitialChunks(initialChunks, reader) {
    return new ReadableStream({
        start(controller) {
            for (const chunk of initialChunks) controller.enqueue(chunk);
        },
        async pull(controller) {
            try {
                const chunk = await reader.read();
                if (chunk.done) controller.close();
                else controller.enqueue(chunk.value);
            } catch (error) {
                controller.error(error);
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
}

async function readInitialChunks(reader) {
    const chunks = [];
    let validation = new Uint8Array(0);
    while (validation.byteLength < 256) {
        const chunk = await reader.read();
        if (chunk.done) break;
        chunks.push(chunk.value);
        const missing = 256 - validation.byteLength;
        if (missing > 0) {
            const part = chunk.value.slice(0, missing);
            const joined = new Uint8Array(validation.byteLength + part.byteLength);
            joined.set(validation, 0);
            joined.set(part, validation.byteLength);
            validation = joined;
        }
    }
    return {chunks, validation};
}

async function fetchRetriedAsset(request, env, pathname) {
    const target = retryTargetPath(pathname);
    if (!target) return notFound();
    const url = new URL(request.url);
    url.pathname = target;
    url.search = '';
    const response = await env.ASSETS.fetch(new Request(url));
    const type = (response.headers.get('content-type') || '').toLowerCase();
    if (!response.ok || !response.body || type.includes('text/html')) {
        response.body?.cancel().catch(() => {});
        return notFound();
    }

    const reader = response.body.getReader();
    const initial = await readInitialChunks(reader);
    if (initial.validation.byteLength === 0 || !validAssetStart(target, initial.validation)) {
        await reader.cancel().catch(() => {});
        return notFound();
    }
    return new Response(streamWithInitialChunks(initial.chunks, reader), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

export default {
    async fetch(request, env) {
        const {pathname} = new URL(request.url);
        if (pathname.startsWith(RETRY_PREFIX)) {
            return fetchRetriedAsset(request, env, pathname);
        }
        if (!isAssetPath(pathname)) {
            // Extensionless page routes (/addons, /packager, /editor, /<id>/editor, ...)
            // go through the assets binding, whose html_handling maps /packager to
            // packager.html and falls back to the SPA shell for project routes.
            return env.ASSETS.fetch(request);
        }
        return notFound();
    },
};
