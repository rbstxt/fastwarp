export function safeStringify(input) {
    if (typeof input === 'object' && input !== null) {
        const seen = new WeakSet();
        return JSON.stringify(input, (_, v) => {
            if (typeof v === 'object' && v !== null) {
                if (seen.has(v)) return Array.isArray(v) ? '[...]' : '{...}';
                seen.add(v);
            }
            return v;
        });
    }
    if (Object.is(input, -0)) return '-0';
    return `${input}`;
}

export function formatMonitorValue(value) {
    if (typeof value === 'number' && !Object.is(value, -0)) {
        value = Number(value.toFixed(6));
    }
    return safeStringify(value);
}

export function sameMonitorText(a, b) {
    if ((a !== null && typeof a === 'object') || (b !== null && typeof b === 'object')) return false;
    return formatMonitorValue(a ?? '') === formatMonitorValue(b ?? '');
}
