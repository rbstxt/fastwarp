// SPDX-License-Identifier: GPL-3.0-only
// Plain-object conversion helpers for the packager contract. They are dependency-free so the
// exact wire format can be tested without webpack or the Scratch packages.

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (typeof Blob === 'undefined' || !(value instanceof Blob));

export const deepClone = value => {
    if (Array.isArray(value)) return value.map(deepClone);
    if (isPlainObject(value)) {
        const result = {};
        for (const key of Object.keys(value)) result[key] = deepClone(value[key]);
        return result;
    }
    return value;
};

export const restoreWireValues = value => {
    if (value === 'Infinity') return Infinity;
    if (Array.isArray(value)) return value.map(restoreWireValues);
    if (isPlainObject(value)) {
        const result = {};
        for (const key of Object.keys(value)) result[key] = restoreWireValues(value[key]);
        return result;
    }
    return value;
};

export const makeWireValues = value => {
    if (value === Infinity) return 'Infinity';
    if (typeof Blob !== 'undefined' && value instanceof Blob) return null;
    if (Array.isArray(value)) return value.map(makeWireValues);
    if (isPlainObject(value)) {
        const result = {};
        for (const key of Object.keys(value)) result[key] = makeWireValues(value[key]);
        return result;
    }
    return value;
};

export const parseOptionsJson = json => restoreWireValues(JSON.parse(json));
export const stringifyOptionsJson = options => JSON.stringify(makeWireValues(options));

const typeOf = value => {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof Blob !== 'undefined' && value instanceof Blob) return 'blob';
    return typeof value;
};

// Same shape-preserving merge as TurboWarp Packager's p4/merge.js: `from` supplies the schema,
// values already in `into` win when their types agree, and keys outside the schema are removed.
export const mergeWithSchema = (into, from) => {
    const typeInto = typeOf(into);
    const typeFrom = typeOf(from);
    if (from === null && typeInto === 'blob') return into;
    if (typeInto !== typeFrom || typeInto === 'undefined') return deepClone(from);
    if (typeInto === 'object') {
        const result = deepClone(into);
        for (const key of Object.keys(from)) result[key] = mergeWithSchema(result[key], from[key]);
        for (const key of Object.keys(result)) {
            if (!Object.prototype.hasOwnProperty.call(from, key)) delete result[key];
        }
        return result;
    }
    return deepClone(into);
};

export const mergeOptions = (imported, defaults) => mergeWithSchema(imported, defaults);

// TurboWarp Packager's persistent-store serialization: store only values differing from the
// current defaults, so a future default still reaches projects whose user never overrode it.
export const serializeOptionDiff = (value, defaultValue) => {
    if (typeof Blob !== 'undefined' && value instanceof Blob) return null;
    if (isPlainObject(defaultValue)) {
        const result = {};
        if (!isPlainObject(value)) return null;
        for (const key of Object.keys(defaultValue)) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
            const serialized = serializeOptionDiff(value[key], defaultValue[key]);
            if (serialized !== null) result[key] = serialized;
        }
        return Object.keys(result).length ? result : null;
    }
    if (Array.isArray(value)) {
        if (!Array.isArray(defaultValue)) return null;
        if (value.length === defaultValue.length && value.every((item, index) => item === defaultValue[index])) return null;
    }
    if (Object.is(value, defaultValue)) return null;
    return value;
};


export const base64Encode = buffer => {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let binary = '';
    for (let at = 0; at < bytes.length; at += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    }
    if (typeof btoa === 'function') return btoa(binary);
    return Buffer.from(bytes).toString('base64');
};

export const base64Decode = text => {
    if (typeof atob === 'function') {
        const binary = atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }
    return new Uint8Array(Buffer.from(text, 'base64'));
};
