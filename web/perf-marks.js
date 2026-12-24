// SPDX-License-Identifier: GPL-3.0-only
//
// `performance.mark` / `performance.measure` helpers for the project load path (metadata,
// project fetch, asset preload, install, BloodWarp compile and the green flag). Every helper is
// a no-op unless the page was opened with `?perf=1`; `web/main.js` prints the marks there.

const active = typeof location !== 'undefined' &&
    new URLSearchParams(location.search).get('perf') === '1';

/** Marks `rustwarp:<name>` and returns its timestamp, or 0 when marks are off. */
export function perfMark(name) {
    if (!active) return 0;
    performance.mark(`rustwarp:${name}`);
    return performance.now();
}

/** Records `rustwarp:<name>` from a timestamp returned by `perfMark` (0 is a no-op). */
export function perfSpan(name, start) {
    if (!active || !start) return;
    performance.measure(`rustwarp:${name}`, {start, end: performance.now()});
}

/**
 * Records a duration another module measured (the engine's compiler reports its own step
 * durations). The measure ends now, so the timeline places it where the result arrived.
 */
export function perfDuration(name, durationMs) {
    if (!active || !Number.isFinite(durationMs)) return;
    const end = performance.now();
    performance.measure(`rustwarp:${name}`, {start: end - durationMs, end});
}
