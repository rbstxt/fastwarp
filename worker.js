// SPDX-License-Identifier: GPL-3.0-only
function isAssetPath(pathname) {
    const name = pathname.split('/').pop() || '';
    return name.includes('.');
}

export default {
    async fetch(request, env) {
        const {pathname} = new URL(request.url);
        if (!isAssetPath(pathname)) {
            return env.ASSETS.fetch(request);
        }
        return new Response('Not found\n', {
            status: 404,
            headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    },
};
