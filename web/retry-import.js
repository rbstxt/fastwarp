// SPDX-License-Identifier: GPL-3.0-only
/// Loads a separate bundle, trying again when it does not arrive: right after a release a file can be
/// missing for a few seconds. Webpack forgets a chunk that failed, so asking again downloads it again.
export async function retryImport(load, delays = [1000, 2000, 4000]) {
    for (const delay of delays) {
        try {
            return await load();
        } catch (error) {
            if (error?.name !== 'ChunkLoadError') throw error;
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
    return load();
}
