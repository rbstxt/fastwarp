// Shared structural and per-record revisions for the mutable monitor-state records.
const versions = new WeakMap();

function revisionsFor(state) {
    if (!state || !(state.map instanceof Map)) return null;
    const existing = versions.get(state);
    if (existing) return existing;
    const version = {value: 0, tick: 0, records: new WeakMap(), patched: new WeakSet()};
    versions.set(state, version);
    const set = state.set.bind(state);
    state.set = (id, delta) => {
        const before = state.map.get(id);
        const beforeVisible = before?.visible;
        if (before && typeof before.merge === 'function' && !version.patched.has(before)) {
            version.patched.add(before);
            const merge = before.merge.bind(before);
            before.merge = change => {
                const changed = merge(change);
                if (changed) version.records.set(before, ++version.tick);
                return changed;
            };
        }
        const result = set(id, delta);
        const after = state.map.get(id);
        if (after && (!before || typeof after.merge !== 'function')) version.records.set(after, ++version.tick);
        if (!before || !after || beforeVisible !== after.visible) version.value++;
        return result;
    };
    const remove = state.delete.bind(state);
    state.delete = id => {
        const size = state.map.size;
        const result = remove(id);
        if (state.map.size !== size) version.value++;
        return result;
    };
    const filter = state.filter.bind(state);
    state.filter = callback => {
        const size = state.map.size;
        const result = filter(callback);
        if (state.map.size !== size) version.value++;
        return result;
    };
    return version;
}

export function monitorStructureVersion(state) {
    return revisionsFor(state)?.value || 0;
}

export function monitorRecordVersion(state, record) {
    return revisionsFor(state)?.records.get(record) || 0;
}
