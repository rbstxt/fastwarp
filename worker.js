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

// What a shared link to a project shows: its title, author and picture, as on TurboWarp. Only programs that make such
// previews get here. Cloudflare answers people who open the page from the assets, without this Worker.
const PROJECT_RE = /^\/(\d+)(?:\/(?:editor|fullscreen|embed|player))?\/?$/;

async function projectInfo(id) {
    try {
        const response = await fetch(`https://api.scratch.mit.edu/projects/${id}`, {
            signal: AbortSignal.timeout(4000),
            cf: {cacheEverything: true, cacheTtlByStatus: {'200-299': 3600, 404: 300, '500-599': 0}},
        });
        if (!response.ok) return null;
        const {title, author} = await response.json();
        return typeof title === 'string' && title ? {id, title, author: author?.username} : null;
    } catch {
        return null; // the page's own card will do
    }
}

function withProjectCard(page, {id, title, author}, origin) {
    const set = (name, value) => ['meta[property="og:' + name + '"]', {element: tag => { tag.setAttribute('content', value); }}];
    const remove = name => [`meta[property="og:${name}"]`, {element: tag => { tag.remove(); }}];
    const handlers = [
        ['title', {element: tag => { tag.setInnerContent(title); }}],
        set('title', title),
        set('image', `https://uploads.scratch.mit.edu/get_image/project/${id}_480x360.png`),
        set('image:width', '480'),
        set('image:height', '360'),
        set('image:alt', title),
        remove('image:type'),
        ['head', {element: head => {
            const add = (name, value) => {
                head.append(`<meta property="og:${name}" content="${value.replace(/[&"<>]/g, c => `&#${c.charCodeAt(0)};`)}">`, {html: true});
            };
            add('url', `${origin}/${id}`);
            if (author) add('author', author);
        }}],
    ];
    return handlers.reduce((rewriter, [selector, handler]) => rewriter.on(selector, handler), new HTMLRewriter()).transform(page);
}

export default {
    async fetch(request, env) {
        const {pathname, origin} = new URL(request.url);
        if (pathname.startsWith(RETRY_PREFIX)) {
            return fetchRetriedAsset(request, env, pathname);
        }
        const project = PROJECT_RE.exec(pathname);
        if (project) {
            const [page, info] = await Promise.all([env.ASSETS.fetch(request), projectInfo(project[1])]);
            return info && page.status === 200 ? withProjectCard(page, info, origin) : page;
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
