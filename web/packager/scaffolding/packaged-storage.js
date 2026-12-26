// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// A small scratch-storage-compatible asset store for packaged projects. The stock library
// carries a fetch worker, upload machinery and retrying proxy tools. Exports only ever read
// their embedded archive or sibling asset files, so those parts are unreachable here. The
// Asset/AssetType/DataFormat semantics and the three default assets are derived from
// TurboWarp/scratch-storage (BSD-3-Clause).

import md5 from 'js-md5';

const DataFormat = {
    JPG: 'jpg',
    JSON: 'json',
    MP3: 'mp3',
    PNG: 'png',
    SB2: 'sb2',
    SB3: 'sb3',
    SVG: 'svg',
    WAV: 'wav',
    TTF: 'ttf',
    OTF: 'otf',
    WOFF: 'woff',
    WOFF2: 'woff2'
};

const AssetType = {
    ImageBitmap: {contentType: 'image/png', name: 'ImageBitmap', runtimeFormat: DataFormat.PNG, immutable: true},
    ImageVector: {contentType: 'image/svg+xml', name: 'ImageVector', runtimeFormat: DataFormat.SVG, immutable: true},
    Project: {contentType: 'application/json', name: 'Project', runtimeFormat: DataFormat.JSON, immutable: false},
    Sound: {contentType: 'audio/x-wav', name: 'Sound', runtimeFormat: DataFormat.WAV, immutable: true},
    Sprite: {contentType: 'application/json', name: 'Sprite', runtimeFormat: DataFormat.JSON, immutable: true},
    Font: {contentType: 'font/ttf', name: 'Font', runtimeFormat: DataFormat.TTF, immutable: true}
};

const bytesToBase64 = data => {
    let binary = '';
    for (let at = 0; at < data.length; at += 32766) {
        binary += String.fromCharCode.apply(null, data.subarray(at, at + 32766));
    }
    return btoa(binary);
};

class Asset {
    constructor (assetType, assetId, dataFormat, data, generateId) {
        this.assetType = assetType;
        this.assetId = assetId;
        this.dependencies = [];
        this.setData(data, dataFormat || assetType.runtimeFormat, generateId);
    }

    setData (data, dataFormat, generateId) {
        if (data && !dataFormat) throw new Error('Data provided without specifying its format');
        this.dataFormat = dataFormat;
        this.data = data;
        if (generateId) this.assetId = md5(data);
        this.clean = !generateId;
    }

    decodeText () {
        return new TextDecoder().decode(this.data);
    }

    encodeTextData (data, dataFormat, generateId) {
        this.setData(new TextEncoder().encode(data), dataFormat, generateId);
    }

    encodeDataURI (contentType) {
        return `data:${contentType || this.assetType.contentType};base64,${bytesToBase64(this.data)}`;
    }
}

const base64ToBytes = text => {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

const DEFAULT_ASSETS = [
    [AssetType.ImageBitmap, DataFormat.PNG, 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAAAAADmVT4XAAADZElEQVR42u3a70vbQBgH8O/7vOibvsmbFUEEWUGGUhQ25nDuhSKIUFDxlYi0SAd94atRmFiHCH2x4W8iiNtwowXRgd1QipJYY3N/1F4kTQ6XLKS9yyHcvWyO8MnT5y53Tw5EcIMESIAESIAESIAESIAEPFVAq/6l8G4oAQCp4aniwbUVJ6BVzafwqKXy1VZMgNb+CHzbyK4ZB+Bi0nnk0VyhsDiSoAmvvnMHmGUVAF6UG+0ffsxRhsRHky/AyCsAUpumX0wAAIs6T4CxDADDtcdZsal6gjmdH8AsAEC6+s8Fa48SFExeAKusAEju+V367AmUCi9ANQ0AU3pwcOw2cMEH0FwAAKz5X228pRLR5AI4TgIAtIDL24oLUE94AB6W7LsH/cONN14Ilh44AOqD9s2LQR1KHiB9zgGgOSGeuA3ocPrME1Q4ANaceyePAzrcjHmAZYs9IBeW4/fzHiAwTCwAgTle9ACZK44ALDT9e6x7gL4aT0BQCHb4AqgA5/1TTOMLoJ7vZSMM0H/GHnCeDnu+CrU8vGYPcN5FADBYD0vCaYPDy+i0p337GSMsS1Z4vA3t9QgAZTt0IuIxFRPSKicAQHlvhk3FXF5GhBByMa8qo/sBO6BarwuYbYrYnFKDYEvE7phKgcxvEQBqnvhgiQCUOgoAO4C3JOS3L/hv23UXxVldBECfcueAqpAa0WGy/QeULREAY6aTXRFDgBuA13+ElOncAERMAGaA9hBQD4gQQHsIRE1AZoD2xrgQS5nOZyHgFKmWDSIG4GRAVidiAE4GRB6AzAB2AKIPQFaA5myHA5AV4ESNugZhC7BLR50lIBPAebrzBGQCKAFQNSIMcDvRTQIwAHxNApM3RBygGK0uyhxwOwGsPAgEnPWj5ycRCNiJtBHlAChGKQVwANzPY+CXSMDNWISiLA9AfRA5IhJQ68UnoQAt+AtOPIBKhJosF8B6UM0yLkAxQk2WCyDX9SiUh1gkQAIkoCuAvjGuquMbuijAtwG7MPL8yBICOHSPk3W8Ne8KcEUdmBi6FADYos+QleIH0N/ogOxd7AD6uAS6WRU8WcBdlgZMG/EnYUlwEpLLoQ4PjzGbiA5UsRMRsbQ+5ziDJmYqJuR6NaMomdXuFuZyPSABEiABEiABEiABEiAc8Bd6VyvCEKGqcQAAAABJRU5ErkJggg=='],
    [AssetType.Sound, DataFormat.WAV, 'UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA=='],
    [AssetType.ImageVector, DataFormat.SVG, 'PD94bWwgdmVyc2lvbj0iMS4wIj8+Cjxzdmcgd2lkdGg9IjEyOCIgaGVpZ2h0PSIxMjgiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgeG1sbnM6c3ZnPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+CiA8Zz4KICA8cmVjdCBmaWxsPSIjQ0NDIiBoZWlnaHQ9IjEyOCIgd2lkdGg9IjEyOCIvPgogIDx0ZXh0IGZpbGw9ImJsYWNrIiB5PSIxMDciIHg9IjM1LjUiIGZvbnQtc2l6ZT0iMTI4Ij4/PC90ZXh0PgogPC9nPgo8L3N2Zz4K']
];

const metadata = new Headers();
const scratchFetch = (resource, options) => fetch(resource, options);

class PackagedStorage {
    constructor () {
        this.defaultAssetId = {};
        this.assets = Object.create(null);
        this.webStores = [];
        this._helpers = [];
        for (const [type, format, text] of DEFAULT_ASSETS) {
            const bytes = base64ToBytes(text);
            const id = md5(bytes);
            this.assets[id] = {type, format, id, data: bytes};
            this.setDefaultAssetId(type, id);
        }
        this._helpers.push({helper: this, priority: 100});
        this._helpers.push({helper: {load: (type, id, format) => this.loadWeb(type, id, format)}, priority: -100});
    }

    get Asset () { return Asset; }
    get AssetType () { return AssetType; }
    get DataFormat () { return DataFormat; }
    static get Asset () { return Asset; }
    static get AssetType () { return AssetType; }

    get scratchFetch () {
        return {
            Headers,
            RequestMetadata: {ProjectId: 'X-Project-ID', RunId: 'X-Run-ID'},
            scratchFetch,
            default: scratchFetch,
            setMetadata: (name, value) => metadata.set(name, value),
            unsetMetadata: name => metadata.delete(name),
            applyMetadata: options => options
        };
    }

    md5 (data) {
        if (Array.isArray(data)) data = new Uint8Array(data);
        return md5(data);
    }

    addHelper (helper, priority = 0) {
        this._helpers.push({helper, priority});
        this._helpers.sort((a, b) => b.priority - a.priority);
    }

    get (assetId) {
        const record = this.assets[assetId];
        return record ? new Asset(record.type, record.id, record.format, record.data) : null;
    }

    cache (assetType, dataFormat, data, id) {
        return this._store(assetType, dataFormat, data, id);
    }

    _store (assetType, dataFormat, data, id) {
        if (!dataFormat) throw new Error('Data cached without specifying its format');
        if (id !== '' && id !== null && typeof id !== 'undefined') {
            if (Object.prototype.hasOwnProperty.call(this.assets, id) && assetType.immutable) return id;
        } else if (assetType.immutable) {
            id = md5(data);
        } else {
            throw new Error('Tried to cache data without an id');
        }
        this.assets[id] = {type: assetType, format: dataFormat, id, data};
        return id;
    }

    createAsset (assetType, dataFormat, data, id, generateId) {
        if (!dataFormat) throw new Error('Tried to create asset without a dataFormat');
        return new Asset(assetType, id, dataFormat, data, generateId);
    }

    addWebStore (types, getFunction) {
        this.webStores.push({types, getFunction});
    }

    addWebSource (types, urlFunction) {
        this.addWebStore(types, urlFunction);
    }

    getDefaultAssetId (type) {
        if (Object.prototype.hasOwnProperty.call(this.defaultAssetId, type.name)) {
            return this.defaultAssetId[type.name];
        }
    }

    setDefaultAssetId (type, id) {
        this.defaultAssetId[type.name] = id;
    }

    loadOwn (assetType, assetId) {
        const asset = this.get(assetId);
        return asset ? Promise.resolve(asset) : null;
    }

    loadWeb (assetType, assetId, dataFormat) {
        const asset = new Asset(assetType, assetId, dataFormat, null);
        for (const store of this.webStores) {
            if (!store.types.includes(assetType)) continue;
            const url = store.getFunction(asset);
            if (!url) continue;
            return fetch(url).then(response => {
                if (response.status === 404) return null;
                if (!response.ok) throw new Error(`HTTP ${response.status} while loading ${url}`);
                return response.arrayBuffer();
            }).then(buffer => buffer ? this.createAsset(assetType, dataFormat, new Uint8Array(buffer), assetId) : null);
        }
        return null;
    }

    load (assetType, assetId, dataFormat) {
        dataFormat = dataFormat || assetType.runtimeFormat;
        const helpers = this._helpers.map(entry => entry.helper);
        const errors = [];
        let index = 0;
        const tryNext = error => {
            if (error) errors.push(error);
            const helper = helpers[index++];
            if (helper) {
                const loading = helper === this
                    ? this.loadOwn(assetType, assetId, dataFormat)
                    : helper.load(assetType, assetId, dataFormat);
                if (loading === null) return tryNext();
                return loading.catch(tryNext);
            }
            if (errors.length) return Promise.reject(errors);
            return Promise.resolve(null);
        };
        return tryNext();
    }

    store () {
        return Promise.reject(new Error('packaged projects cannot store assets'));
    }
}

export default PackagedStorage;
