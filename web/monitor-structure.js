// Shared structural revision for the mutable monitor-state records.
const versions = new WeakMap();

export function monitorStructureVersion(state) {
    if (!state || !(state.map instanceof Map)) return 0;
    const existing = versions.get(state);
    if (existing) return existing.value;
    const version = {value: 0};
    versions.set(state, version);
    const set = state.set.bind(state);
    state.set = (id, delta) => {
        const before = state.map.get(id);
        const beforeVisible = before?.visible;
        const result = set(id, delta);
        const after = state.map.get(id);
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
    return version.value;
}
