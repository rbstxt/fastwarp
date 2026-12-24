// Unit tests for the placeholder packager host's contract with the Rust page.
import test from 'node:test';
import assert from 'node:assert/strict';
import {connectPackager} from '../packager/host.js';

globalThis.window = {
    confirm: () => true,
    open: () => {},
};
globalThis.document = {title: ''};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('placeholder host loads a fixed project and returns a fixed result', async () => {
    const events = [];
    const api = connectPackager({event: json => events.push(JSON.parse(json))});
    assert.equal(globalThis.window.fastwarpPackager, api);

    api.load('id', '60917032');
    assert.equal(events[0].type, 'project-cleared');
    await wait(80);
    const project = events.find(event => event.type === 'project');
    assert.ok(project, 'project event arrives');
    assert.equal(project.projectId, '60917032');
    assert.equal(project.uniqueId, '#60917032');
    assert.equal(project.title, 'Example Project');
    assert.deepEqual(project.cloudVariables, ['☁ score']);
    assert.equal(project.storedConfig, false);
    assert.equal(project.usesSteamworks, false);
    assert.equal(typeof project.defaults.turbo, 'boolean');
    assert.equal(project.defaults.projectId, '60917032');
    assert.equal(project.defaults.app.packageName, 'example-project');
    assert.equal(project.defaults.cloudVariables.custom['☁ score'], 'ws');
    assert.equal(project.options.app.windowTitle, 'Example Project');

    events.length = 0;
    api.pack(JSON.stringify({...project.options, maxClones: 'Infinity'}));
    assert.equal(events[0].type, 'result-cleared');
    assert.equal(events[1].type, 'progress');
    await wait(120);
    const result = events.find(event => event.type === 'result');
    assert.ok(result, 'result event arrives');
    assert.equal(result.filename, 'Example Project.html');
    assert.ok(result.size > 0);
    const hidden = events.filter(event => event.type === 'progress').at(-1);
    assert.equal(hidden.visible, false);

    // No project event leaks after cancel().
    events.length = 0;
    api.load('id', '123');
    api.cancel();
    await wait(80);
    assert.equal(events.some(event => event.type === 'project'), false);
});

test('placeholder host validates load arguments and exposes every contract method', async () => {
    const events = [];
    const api = connectPackager({event: json => events.push(JSON.parse(json))});
    for (const method of [
        'load', 'pickProject', 'cancel', 'pack', 'preview', 'pickImage', 'clearImage',
        'exportSettings', 'importSettings', 'saveOptions', 'downloadAgain', 'openUrl', 'confirm',
    ]) {
        assert.equal(typeof api[method], 'function', method);
    }
    api.load('id', 'no digits');
    await wait(20);
    assert.equal(events[0]?.type, 'error');

    events.length = 0;
    api.load('url', 'ftp://example.com/a.sb3');
    await wait(20);
    assert.equal(events[0]?.type, 'error');
    assert.equal(api.confirm('ok?'), true);

    events.length = 0;
    api.clearImage('icon');
    assert.deepEqual(events[0], {type: 'image', slot: 'icon', name: null, width: 0, height: 0, png: ''});
});
