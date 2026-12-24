// SPDX-License-Identifier: GPL-3.0-only
// Browser-side implementation of the FastWarp Packager contract. The Rust page supplies an
// `event` function (normally the wasm export named packager_event); this module owns project
// loading, packaging, persistence, images, previews and downloads.

import * as ExtendedJSON from '@turbowarp/json';
import Packager from './packager/web/export.js';
import loadProject from './packager/load-project.js';
import request from './common/request.js';
import {AbortError, CannotAccessProjectError, UnavailableTargetError, UnknownNetworkError, UserError} from './common/errors.js';
import {readAsArrayBuffer, readAsText} from './common/readers.js';
import Database from './common/idb.js';
import escapeXML from './common/escape-xml.js';
import {
    base64Decode,
    base64Encode,
    deepClone,
    mergeOptions,
    parseOptionsJson,
    stringifyOptionsJson,
    serializeOptionDiff,
    makeWireValues,
} from './options-codec.js';
import messages_ca from './locales/ca.json';
import messages_cs from './locales/cs.json';
import messages_de from './locales/de.json';
import messages_en from './locales/en.json';
import messages_es from './locales/es.json';
import messages_fi from './locales/fi.json';
import messages_fr from './locales/fr.json';
import messages_hu from './locales/hu.json';
import messages_it from './locales/it.json';
import messages_ja from './locales/ja.json';
import messages_ko from './locales/ko.json';
import messages_lt from './locales/lt.json';
import messages_nb from './locales/nb.json';
import messages_nl from './locales/nl.json';
import messages_pl from './locales/pl.json';
import messages_pt_br from './locales/pt-br.json';
import messages_pt from './locales/pt.json';
import messages_ru from './locales/ru.json';
import messages_sl from './locales/sl.json';
import messages_sv from './locales/sv.json';
import messages_tr from './locales/tr.json';
import messages_uk from './locales/uk.json';
import messages_zh_cn from './locales/zh-cn.json';
import messages_zh_tw from './locales/zh-tw.json';

const ALMOST_INFINITY = 9999999999;
const SETTINGS_DATABASE = 'p4-local-settings';
const SETTINGS_STORE = 'blobs';
const IMAGE_SLOTS = {
    icon: ['app', 'icon'],
    cursor: ['cursor', 'custom'],
    loading: ['loadingScreen', 'image'],
};
const IMAGE_STORE_KEYS = {
    icon: 'PackagerOptions.icon',
    cursor: 'PackagerOptions.customCursorIcon',
    loading: 'PackagerOptions.loadingScreenImage',
};

const messageTables = {
    'ca': messages_ca,
    'cs': messages_cs,
    'de': messages_de,
    'en': messages_en,
    'es': messages_es,
    'fi': messages_fi,
    'fr': messages_fr,
    'hu': messages_hu,
    'it': messages_it,
    'ja': messages_ja,
    'ko': messages_ko,
    'lt': messages_lt,
    'nb': messages_nb,
    'nl': messages_nl,
    'pl': messages_pl,
    'pt-br': messages_pt_br,
    'pt': messages_pt,
    'ru': messages_ru,
    'sl': messages_sl,
    'sv': messages_sv,
    'tr': messages_tr,
    'uk': messages_uk,
    'zh-cn': messages_zh_cn,
    'zh-tw': messages_zh_tw,
};

const translate = id => {
    const language = (globalThis.document?.documentElement?.lang || globalThis.navigator?.language || 'en').toLowerCase();
    const tables = [messageTables[language], messageTables[language.split('-')[0]], messageTables.en];
    const [section, key] = id.split('.');
    for (const table of tables) {
        const entry = table?.[section]?.[key];
        const value = typeof entry === 'string' ? entry : entry?.string;
        if (value) return value;
    }
    return id;
};

const extractProjectId = text => (String(text).match(/\d+/) || [''])[0];
const isValidURL = text => {
    try {
        const url = new URL(text);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (_) {
        return false;
    }
};
const getTitleFromURL = url => {
    const match = String(url).match(/\/([^/]+)\.sb[23]?$/i);
    return match ? decodeURIComponent(match[1]) : '';
};

const getProjectMetadata = async id => {
    try {
        const meta = await request({
            url: [
                `https://trampoline.turbowarp.org/api/projects/${id}`,
                `https://trampoline.turbowarp.xyz/api/projects/${id}`,
            ],
            type: 'json',
        });
        return {
            title: meta.title,
            token: meta.project_token,
        };
    } catch (error) {
        if (error && error.status === 404) throw new CannotAccessProjectError(`Cannot access project ${id}`);
        throw error;
    }
};

const downloadURL = (filename, url) => {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
};

const makeNamedBlob = (buffer, type, name) => {
    const blob = new Blob([buffer], {type});
    blob.name = name;
    return blob;
};

const serializeBlobs = async object => {
    if (Array.isArray(object)) return object.slice();
    if (object instanceof Blob) {
        return {
            __isBlob: true,
            type: object.type,
            name: object.name || '',
            data: base64Encode(await readAsArrayBuffer(object)),
        };
    }
    if (object !== null && typeof object === 'object') {
        const result = {};
        for (const key of Object.keys(object)) result[key] = await serializeBlobs(object[key]);
        return result;
    }
    return object;
};

const deserializeBlobs = object => {
    if (Array.isArray(object)) return object.slice();
    if (object !== null && typeof object === 'object') {
        if (object.__isBlob) return makeNamedBlob(base64Decode(object.data).buffer, object.type, object.name);
        const result = {};
        for (const key of Object.keys(object)) result[key] = deserializeBlobs(object[key]);
        return result;
    }
    return object;
};

class Task extends EventTarget {
    constructor(emit) {
        super();
        this.emit = emit;
        this.aborted = false;
        this.abortCallbacks = [];
        this.setProgress(0, '');
    }

    abort() {
        if (this.aborted) return;
        this.aborted = true;
        for (const callback of this.abortCallbacks.splice(0)) {
            try { callback(); } catch (error) { console.warn(error); }
        }
        this.dispatchEvent(new Event('abort'));
        this.hide();
    }

    whenAbort(callback) {
        if (this.aborted) callback();
        else this.abortCallbacks.push(callback);
    }

    setProgress(value, text) {
        if (!this.aborted) this.emit('progress', {visible: true, value: Math.max(0, Math.min(1, value || 0)), text: text || ''});
    }

    setProgressText(text) {
        if (!this.aborted) this.emit('progress', {visible: true, value: 0, text});
    }

    hide() {
        this.emit('progress', {visible: false, value: 0, text: ''});
    }

    do(promise) {
        if (this.aborted) return Promise.reject(new AbortError());
        return Promise.race([
            promise,
            new Promise((_, reject) => this.whenAbort(() => reject(new AbortError()))),
        ]);
    }
}

// TurboWarp Packager's preview opens a shell window, then moves the generated HTML blob into a
// sandboxed iframe. document.write() is used inside the iframe so the project still behaves as a
// normal top-level HTML document.
class Preview {
    constructor() {
        const source = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeXML(translate('preview.loading'))}</title>
<style>body{background:#000;color:#fff;font-family:sans-serif;margin:0}.center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column}.bar{width:200px;height:10px;border:1px solid #fff}.fill{height:100%;width:0;background:#fff}iframe{position:absolute;inset:0;width:100%;height:100%;border:0}[hidden]{display:none!important}</style>
</head><body><div class="center"><div class="bar"><div class="fill"></div></div></div><iframe sandbox="allow-scripts allow-same-origin allow-pointer-lock allow-popups allow-modals allow-forms allow-downloads" allow="fullscreen; autoplay; camera; microphone; gamepad; clipboard-write" hidden></iframe>
<script>(function(){var frame=document.querySelector('iframe'),fill=document.querySelector('.fill'),center=document.querySelector('.center'),blob=null;var loader='data:text/html;charset=utf-8,'+encodeURIComponent('<script>window.addEventListener("message",function(e){e.data.text().then(function(html){document.open();document.write(html);document.close()})},{once:true});parent.postMessage("ready","*")<'+'/script>');
window.addEventListener('message',function(e){var d=e.data||{};if(e.source===frame.contentWindow&&d==='ready'&&blob){frame.contentWindow.postMessage(blob,'*');return}if(d.blob){blob=d.blob;if(typeof d.title==='string')document.title=d.title;frame.src=loader;frame.hidden=false;center.hidden=true;frame.focus()}if(typeof d.progress==='number')fill.style.width=(d.progress*100)+'%'});
window.opener&&window.opener.postMessage({preview:'hello'},'*')})()</script></body></html>`;
        const url = URL.createObjectURL(new Blob([source], {type: 'text/html'}));
        this.window = window.open(url);
        if (!this.window) throw new Error('Cannot open popup');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        this.metadata = null;
        this.listener = event => {
            if (event.source === this.window && event.data && event.data.preview === 'hello' && this.metadata) {
                this.window.postMessage(this.metadata, '*');
            }
        };
        window.addEventListener('message', this.listener);
    }

    setContent(blob, title) {
        this.metadata = {blob, title};
        this.window.postMessage(this.metadata, '*');
    }

    setProgress(progress, text) {
        if (!this.window.closed) this.window.postMessage({progress, text}, '*');
    }

    close() {
        window.removeEventListener('message', this.listener);
        if (!this.window.closed) this.window.close();
    }
}

export const connectPackager = ({event}) => {
    if (typeof event !== 'function') throw new TypeError('connectPackager requires an event function');
    if (window.fastwarpPackager) return window.fastwarpPackager;

    const emit = (type, fields) => event(JSON.stringify({type, ...fields}));
    const emitError = error => {
        if (error instanceof AbortError) return;
        console.error(error);
        let message = error && error.message ? error.message : String(error);
        if (error instanceof CannotAccessProjectError) message = translate('p4.cannotAccessProject');
        else if (error instanceof UnavailableTargetError) {
            message = document.documentElement.lang.startsWith('ja') ?
                'この形式はまだ準備中です。今はHTMLかZipを選んでください。' :
                'This environment is not ready yet. For now, choose Plain HTML or Zip.';
        } else if (error instanceof UnknownNetworkError) message = translate('p4.networkError').replace('{url}', error.url);
        emit('error', {message});
    };

    const database = new Database(SETTINGS_DATABASE, 1, SETTINGS_STORE);
    const idbRequest = async (mode, callback) => {
        const {transaction, store} = await database.createTransaction(mode);
        return new Promise((resolve, reject) => {
            Database.setTransactionErrorHandler(transaction, reject);
            let settled = false;
            const finish = value => {
                if (!settled) {
                    settled = true;
                    resolve(value);
                }
            };
            callback(store, finish);
        });
    };
    const imageKey = (slot, uniqueId) => `${IMAGE_STORE_KEYS[slot]}.${uniqueId}`;
    const getStoredImage = async (slot, uniqueId) => {
        try {
            return await idbRequest('readonly', (store, finish) => {
                const query = store.get(imageKey(slot, uniqueId));
                query.onsuccess = () => {
                    const result = query.result;
                    if (!result) return finish(null);
                    if (result.data instanceof Blob) {
                        // Older versions stored File objects. Clone immediately to avoid
                        // Firefox's spurious NotFoundError when the object is read later.
                        readAsArrayBuffer(result.data).then(data =>
                            finish(makeNamedBlob(data, result.data.type, result.data.name)), () => finish(null));
                        return;
                    }
                    finish(makeNamedBlob(result.data, result.type, result.name));
                };
                query.onerror = () => finish(null);
            });
        } catch (error) {
            console.warn(error);
            return null;
        }
    };
    const setStoredImage = async (slot, uniqueId, file) => {
        try {
            const data = file ? await readAsArrayBuffer(file) : null;
            await idbRequest('readwrite', (store, finish) => {
                const query = file ? store.put({
                    id: imageKey(slot, uniqueId),
                    data,
                    type: file.type,
                    name: file.name || 'image',
                }) : store.delete(imageKey(slot, uniqueId));
                query.onsuccess = () => finish();
                query.onerror = () => finish();
            });
        } catch (error) {
            console.warn(error);
        }
    };

    const state = {
        projectData: null,
        defaults: null,
        options: null,
        images: {icon: null, cursor: null, loading: null},
        task: null,
        result: null,
        previewer: null,
        dragDepth: 0,
    };

    const setImageAtPath = (options, slot, value) => {
        const [first, second] = IMAGE_SLOTS[slot];
        options[first][second] = value;
    };
    const getImageAtPath = (options, slot) => {
        const [first, second] = IMAGE_SLOTS[slot];
        return options?.[first]?.[second] || null;
    };

    const storageKey = uniqueId => `PackagerOptions.${uniqueId}`;

    const emitImage = async slot => {
        const file = state.images[slot];
        if (!file) {
            emit('image', {slot, name: null, width: 0, height: 0, png: ''});
            return;
        }
        try {
            const url = URL.createObjectURL(file);
            try {
                const image = await new Promise((resolve, reject) => {
                    const element = new Image();
                    element.onload = () => resolve(element);
                    element.onerror = () => reject(new Error('Image could not be loaded'));
                    element.src = url;
                });
                const scale = Math.min(1, 256 / Math.max(image.naturalWidth, image.naturalHeight));
                const width = Math.max(1, Math.round(image.naturalWidth * scale));
                const height = Math.max(1, Math.round(image.naturalHeight * scale));
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                canvas.getContext('2d').drawImage(image, 0, 0, width, height);
                const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
                const png = base64Encode(await readAsArrayBuffer(blob));
                emit('image', {slot, name: file.name || 'image', width, height, png});
            } finally {
                URL.revokeObjectURL(url);
            }
        } catch (error) {
            emitError(error);
        }
    };

    const buildDefaults = projectData => {
        const defaults = Packager.DEFAULT_OPTIONS();
        defaults.projectId = projectData.projectId || `p4-${projectData.uniqueId}`;
        for (const variable of projectData.project.analysis.stageVariables.filter(each => each.isCloud)) {
            defaults.cloudVariables.custom[variable.name] = 'ws';
        }
        defaults.app.packageName = Packager.getDefaultPackageNameFromFileName(projectData.title);
        defaults.app.windowTitle = Packager.getWindowTitleFromFileName(projectData.title);
        return defaults;
    };

    const attachImages = options => {
        const result = deepClone(options);
        for (const slot of Object.keys(IMAGE_SLOTS)) setImageAtPath(result, slot, state.images[slot]);
        if (result.maxClones === ALMOST_INFINITY) result.maxClones = Infinity;
        return result;
    };

    const emitProject = async projectData => {
        state.defaults = buildDefaults(projectData);
        let imported = null;
        let storedConfig = false;
        try {
            const text = localStorage.getItem(storageKey(projectData.uniqueId));
            if (text) {
                storedConfig = true;
                imported = parseOptionsJson(text);
            }
        } catch (error) {
            console.warn(error);
        }
        state.options = imported ? mergeOptions(imported, state.defaults) : deepClone(state.defaults);
        await Promise.all(Object.keys(IMAGE_SLOTS).map(async slot => {
            state.images[slot] = await getStoredImage(slot, projectData.uniqueId);
        }));
        const hasStoredProjectConfig = projectData.project.analysis.stageComments.some(text =>
            text.split('\n').some(line => line.endsWith(' // _twconfig_')));
        emit('project', {
            projectId: projectData.projectId ? String(projectData.projectId) : null,
            uniqueId: projectData.uniqueId,
            title: projectData.title,
            cloudVariables: projectData.project.analysis.stageVariables.filter(each => each.isCloud).map(each => each.name),
            storedConfig: hasStoredProjectConfig,
            usesSteamworks: Boolean(projectData.project.analysis.usesSteamworks),
            defaults: makeWireValues(state.defaults),
            options: makeWireValues(state.options),
        });
        await Promise.all(Object.keys(IMAGE_SLOTS).map(emitImage));
    };

    const clearProjectState = () => {
        state.projectData = null;
        state.defaults = null;
        state.options = null;
        state.images = {icon: null, cursor: null, loading: null};
    };

    const abortTask = () => {
        if (state.task) {
            state.task.abort();
            state.task = null;
        }
    };

    const startTask = () => {
        abortTask();
        state.task = new Task(emit);
        return state.task;
    };

    const clearResult = () => {
        if (state.previewer) {
            state.previewer.close();
            state.previewer = null;
        }
        if (state.result) {
            URL.revokeObjectURL(state.result.url);
            state.result = null;
            emit('result-cleared');
        }
    };

    const loadFile = async file => {
        if (!file) throw new UserError(translate('select.noFileSelected'));
        const task = startTask();
        clearResult();
        clearProjectState();
        emit('project-cleared');
        try {
            const uniqueId = `@${file.name}`;
            const progressCallback = (type, a, b) => {
                if (type === 'fetch') task.setProgress(a, translate('progress.loadingProjectData'));
                else if (type === 'assets') task.setProgress(a / Math.max(1, b), translate('progress.loadingAssets').replace('{complete}', a).replace('{total}', b));
                else if (type === 'compress') task.setProgress(a, translate('progress.compressingProject'));
            };
            task.setProgress(0, translate('progress.compressingProject'));
            const loader = await loadProject.fromFile(file, progressCallback);
            task.whenAbort(loader.terminate);
            const project = await task.do(loader.promise);
            const projectData = {projectId: null, uniqueId, title: file.name, project};
            state.projectData = projectData;
            await emitProject(projectData);
            task.hide();
        } catch (error) {
            task.hide();
            emitError(error);
        } finally {
            if (state.task === task) state.task = null;
        }
    };

    const load = async (kind, value) => {
        if (kind === 'file') return loadFile(value);
        const task = startTask();
        clearResult();
        clearProjectState();
        emit('project-cleared');
        try {
            let id = null;
            let uniqueId;
            let title;
            let loader;
            const progressCallback = (type, a, b) => {
                if (type === 'fetch') task.setProgress(a, translate('progress.loadingProjectData'));
                else if (type === 'assets') task.setProgress(a / Math.max(1, b), translate('progress.loadingAssets').replace('{complete}', a).replace('{total}', b));
                else if (type === 'compress') task.setProgress(a, translate('progress.compressingProject'));
            };
            if (kind === 'id') {
                id = extractProjectId(value);
                if (!id) throw new UserError(translate('select.invalidId'));
                uniqueId = `#${id}`;
                task.setProgress(0, translate('progress.loadingProjectMetadata'));
                const metadata = await task.do(getProjectMetadata(id));
                title = metadata.title;
                task.setProgress(0, translate('progress.loadingProjectData'));
                loader = await task.do(loadProject.fromID(id, metadata.token, progressCallback, task));
            } else if (kind === 'url') {
                if (!isValidURL(value)) throw new UserError(translate('select.invalidUrl'));
                uniqueId = `$${value}`;
                title = getTitleFromURL(value);
                task.setProgress(0, translate('progress.loadingProjectData'));
                loader = await task.do(loadProject.fromURL(value, progressCallback, task));
            } else {
                throw new Error(`Unknown project source: ${kind}`);
            }
            task.whenAbort(loader.terminate);
            const project = await task.do(loader.promise);
            const projectData = {projectId: id, uniqueId, title, project};
            state.projectData = projectData;
            await emitProject(projectData);
            task.hide();
        } catch (error) {
            task.hide();
            emitError(error);
        } finally {
            if (state.task === task) state.task = null;
        }
    };

    const pickFile = (accept, callback) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.addEventListener('change', () => callback(input.files && input.files[0]), {once: true});
        document.body.appendChild(input);
        input.click();
        input.remove();
    };

    const parseSuppliedOptions = optionsJson => {
        const parsed = parseOptionsJson(optionsJson);
        if (!state.defaults) return parsed;
        const merged = mergeOptions(parsed, state.defaults);
        if (merged.maxClones === ALMOST_INFINITY) merged.maxClones = Infinity;
        return merged;
    };

    const runPackager = async (task, options) => {
        if (!state.projectData) throw new UserError(translate('select.loadToContinue'));
        const packager = new Packager();
        packager.options = attachImages(options);
        packager.project = state.projectData.project;
        task.whenAbort(() => packager.abort());
        task.setProgress(0, translate('progress.loadingScripts'));
        packager.addEventListener('fetch-extensions', ({detail}) => {
            task.setProgress(detail.progress, translate('progress.downloadingExtensions'));
        });
        packager.addEventListener('large-asset-fetch', ({detail}) => {
            let thing = null;
            if (detail.asset.startsWith('nwjs-')) thing = 'NW.js';
            else if (detail.asset.startsWith('electron-')) thing = 'Electron';
            else if (detail.asset === 'webview-mac') thing = 'WKWebView';
            else if (detail.asset === 'steamworks.js') thing = 'Steamworks.js';
            const text = thing ? translate('progress.loadingLargeAsset').replace('{thing}', thing) : translate('progress.loadingScripts');
            task.setProgress(detail.progress, text);
        });
        packager.addEventListener('zip-progress', ({detail}) => {
            task.setProgress(detail.progress, translate('progress.compressingProject'));
        });
        const generated = await task.do(packager.package());
        generated.blob = new Blob([generated.data], {type: generated.type});
        generated.url = URL.createObjectURL(generated.blob);
        return generated;
    };

    const packageCommon = async (optionsJson, preview) => {
        const task = startTask();
        clearResult();
        try {
            const options = parseSuppliedOptions(optionsJson);
            if (preview) options.target = 'html';
            if (preview) {
                state.previewer = new Preview();
                const setProgress = task.setProgress.bind(task);
                const setProgressText = task.setProgressText.bind(task);
                task.setProgress = (value, text) => {
                    setProgress(value, text);
                    state.previewer?.setProgress(value, text);
                };
                task.setProgressText = text => {
                    setProgressText(text);
                    state.previewer?.setProgress(0, text);
                };
            }
            const result = await task.do(runPackager(task, options));
            state.result = result;
            task.hide();
            if (preview) {
                state.previewer.setContent(result.blob, options.app.windowTitle);
            } else {
                downloadURL(result.filename, result.url);
                emit('result', {filename: result.filename, size: result.blob.size});
            }
        } catch (error) {
            task.hide();
            if (state.previewer) {
                state.previewer.close();
                state.previewer = null;
            }
            emitError(error);
        } finally {
            if (state.task === task) state.task = null;
        }
    };

    const saveOptions = optionsJson => {
        try {
            if (!state.projectData) return;
            const parsed = parseSuppliedOptions(optionsJson);
            state.options = parsed;
            const serialized = serializeOptionDiff(parsed, state.defaults);
            if (serialized === null) localStorage.removeItem(storageKey(state.projectData.uniqueId));
            else localStorage.setItem(storageKey(state.projectData.uniqueId), stringifyOptionsJson(makeWireValues(serialized)));
            abortTask();
            clearResult();
        } catch (error) {
            emitError(error);
        }
    };

    const setImage = (slot, file) => {
        if (!IMAGE_SLOTS[slot] || !state.projectData) return;
        state.images[slot] = file || null;
        setStoredImage(slot, state.projectData.uniqueId, file || null);
        emitImage(slot);
    };

    const exportSettings = async optionsJson => {
        try {
            const options = attachImages(parseSuppliedOptions(optionsJson));
            const serialized = await serializeBlobs(options);
            const blob = new Blob([ExtendedJSON.stringify(serialized)], {type: 'application/json'});
            const url = URL.createObjectURL(blob);
            downloadURL('fastwarp-packager-settings.json', url);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) {
            emitError(error);
        }
    };

    const applyImportedOptions = options => {
        if (!state.defaults) return;
        const merged = mergeOptions(deserializeBlobs(options), state.defaults);
        if (merged.maxClones === ALMOST_INFINITY) merged.maxClones = Infinity;
        state.options = merged;
        for (const slot of Object.keys(IMAGE_SLOTS)) {
            state.images[slot] = getImageAtPath(merged, slot);
            setStoredImage(slot, state.projectData.uniqueId, state.images[slot]);
            setImageAtPath(merged, slot, null);
        }
        const serialized = serializeOptionDiff(merged, state.defaults);
        if (serialized === null) localStorage.removeItem(storageKey(state.projectData.uniqueId));
        else localStorage.setItem(storageKey(state.projectData.uniqueId), stringifyOptionsJson(makeWireValues(serialized)));
        emit('options', {options: makeWireValues(merged)});
        for (const slot of Object.keys(IMAGE_SLOTS)) emitImage(slot);
    };

    const importSettings = () => {
        pickFile('.json,application/json', async file => {
            if (!file) return;
            try {
                const parsed = ExtendedJSON.parse(await readAsText(file));
                const deserialized = deserializeBlobs(parsed);
                const merged = state.defaults ? mergeOptions(deserialized, state.defaults) : deserialized;
                const unsafe = Packager.usesUnsafeOptions(merged);
                if (!unsafe || window.confirm(translate('options.confirmImportUnsafe'))) applyImportedOptions(parsed);
            } catch (error) {
                emitError(error);
            }
        });
    };

    const pickProject = () => {
        pickFile('.sb,.sb2,.sb3', file => {
            if (file) loadFile(file);
        });
    };

    const onDragEnter = event => {
        if (!event.dataTransfer || ![...event.dataTransfer.types].includes('Files')) return;
        event.preventDefault();
        state.dragDepth++;
        emit('drag', {over: true});
    };
    const onDragOver = event => {
        if (!event.dataTransfer || ![...event.dataTransfer.types].includes('Files')) return;
        event.preventDefault();
    };
    const onDragLeave = event => {
        if (!event.dataTransfer || ![...event.dataTransfer.types].includes('Files')) return;
        state.dragDepth = Math.max(0, state.dragDepth - 1);
        if (!state.dragDepth) emit('drag', {over: false});
    };
    const onDrop = event => {
        if (!event.dataTransfer || ![...event.dataTransfer.types].includes('Files')) return;
        event.preventDefault();
        state.dragDepth = 0;
        emit('drag', {over: false});
        const file = event.dataTransfer.files && event.dataTransfer.files[0];
        if (file && /\.sb[23]?$/i.test(file.name)) loadFile(file);
    };
    document.addEventListener('dragenter', onDragEnter);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('dragleave', onDragLeave);
    document.addEventListener('drop', onDrop);

    // `?import_from=<origin>`: the window that opened this page hands over its project. The messages
    // are those of TurboWarp Packager (src/p4/import-external-project.js), so its integrations work.
    const importFromOpener = () => {
        const origin = new URLSearchParams(globalThis.location?.search).get('import_from');
        const opener = window.opener || window.parent;
        if (!origin || !isValidURL(origin) || !opener || opener === window) return;
        let task = null;
        const onMessage = message => {
            if (message.origin !== origin || message.source !== opener) return;
            const data = message.data?.p4;
            if (data?.type === 'start-import' && !task) {
                task = startTask();
                task.setProgress(0, translate('progress.loadingProjectData'));
            } else if (task && (data?.type === 'finish-import' || data?.type === 'cancel-import')) {
                window.removeEventListener('message', onMessage);
                if (task.aborted) return;
                if (data.type === 'finish-import') loadFile(new File([data.data], data.name || 'Untitled'));
                else abortTask();
            }
        };
        window.addEventListener('message', onMessage);
        opener.postMessage({p4: {type: 'ready-for-import'}}, origin);
    };

    const api = {
        load(kind, value) { load(kind, value); },
        pickProject,
        cancel() { abortTask(); },
        pack(optionsJson) { packageCommon(optionsJson, false); },
        preview(optionsJson) { packageCommon(optionsJson, true); },
        pickImage(slot) { pickFile('image/*', file => { if (file) setImage(slot, file); }); },
        clearImage(slot) { setImage(slot, null); },
        exportSettings(optionsJson) { exportSettings(optionsJson); },
        importSettings,
        saveOptions,
        downloadAgain() { if (state.result) downloadURL(state.result.filename, state.result.url); },
        openUrl(url) { window.open(url, '_blank', 'noopener'); },
        confirm(message) { return window.confirm(message); },
    };
    window.fastwarpPackager = api;
    importFromOpener();
    return api;
};

export default connectPackager;
