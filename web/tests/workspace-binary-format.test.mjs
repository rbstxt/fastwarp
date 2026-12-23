// SPDX-License-Identifier: GPL-3.0-only
//
// Regression test for web/workspace-binary.js after removing intermediate block/input/field
// copies from encodeWorkspaceBinary(): verifies the binary layout, string table, comments,
// links, fields and mutation encoding stay identical to the Rust decoder's format.
//
// Run with: node --test web/tests/workspace-binary-format.test.mjs
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {TAG_WORKSPACE_BINARY, encodeWorkspaceBinary, frameWorkspaceBinary} from '../workspace-binary.js';

const NONE_U32 = 0xffffffff;

function decode(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    const u8 = () => bytes[pos++];
    const u16 = () => {
        const value = view.getUint16(pos, true);
        pos += 2;
        return value;
    };
    const u32 = () => {
        const value = view.getUint32(pos, true);
        pos += 4;
        return value;
    };
    const f32 = () => {
        const value = view.getFloat32(pos, true);
        pos += 4;
        return value;
    };
    const magic = u32();
    const stringCount = u32();
    const strings = [];
    for (let i = 0; i < stringCount; i++) {
        const len = u32();
        strings.push(new TextDecoder().decode(bytes.subarray(pos, pos + len)));
        pos += len;
    }
    const str = idx => (idx === NONE_U32 ? null : strings[idx]);
    const variables = [];
    for (let i = 0, count = u32(); i < count; i++) {
        variables.push({
            id: str(u32()),
            name: str(u32()),
            type: str(u32()),
            flags: u8(),
        });
    }
    const comments = [];
    for (let i = 0, count = u32(); i < count; i++) {
        comments.push({
            id: str(u32()),
            blockId: str(u32()),
            text: str(u32()),
            x: f32(),
            y: f32(),
            width: f32(),
            height: f32(),
            minimized: u8(),
        });
    }
    const roots = [];
    for (let i = 0, count = u32(); i < count; i++) roots.push(str(u32()));
    const decodeMutation = () => {
        const tagName = str(u32());
        const attrs = {};
        for (let i = 0, count = u16(); i < count; i++) {
            const name = str(u32());
            attrs[name] = str(u32());
        }
        const extra = str(u32());
        const children = [];
        for (let i = 0, count = u16(); i < count; i++) children.push(decodeMutation());
        return {tagName, attrs, extra, children};
    };
    const blocks = [];
    for (let i = 0, count = u32(); i < count; i++) {
        const id = str(u32());
        const opcode = str(u32());
        const x = f32();
        const y = f32();
        const flags = u8();
        const next = flags & 2 ? str(u32()) : null;
        const fields = [];
        for (let j = 0, fieldCount = u16(); j < fieldCount; j++) {
            fields.push({
                name: str(u32()),
                value: str(u32()),
                id: str(u32()),
                variableType: str(u32()),
            });
        }
        const inputs = [];
        for (let j = 0, inputCount = u16(); j < inputCount; j++) {
            inputs.push({
                name: str(u32()),
                active: str(u32()),
                shadow: str(u32()),
                isStatement: u8(),
            });
        }
        const mutation = flags & 4 ? decodeMutation() : null;
        blocks.push({id, opcode, x, y, flags, next, fields, inputs, mutation});
    }
    assert.equal(pos, bytes.byteLength);
    return {magic, strings, variables, comments, roots, blocks};
}

function fixture() {
    const block = (id, extra) => ({
        id,
        opcode: extra.opcode,
        next: extra.next ?? null,
        parent: null,
        inputs: extra.inputs ?? {},
        fields: extra.fields ?? {},
        shadow: Boolean(extra.shadow),
        topLevel: Boolean(extra.topLevel),
        x: extra.x ?? 0,
        y: extra.y ?? 0,
        ...(extra.mutation ? {mutation: extra.mutation} : {}),
        ...(extra.comment ? {comment: extra.comment} : {}),
    });
    const blocks = {
        root: block('root', {
            opcode: 'event_whenflagclicked',
            topLevel: true,
            x: 12,
            y: 34,
            next: 'move',
            comment: 'c2',
        }),
        move: block('move', {
            opcode: 'motion_movesteps',
            fields: {STEPS: {name: 'STEPS', value: 10}},
            inputs: {STEPS: {name: 'STEPS', block: 'num', shadow: 'num'}},
            mutation: {tagName: 'mutation', proccode: 'go', argumentids: '["a"]', children: []},
        }),
        num: block('num', {
            opcode: 'math_number',
            shadow: true,
            fields: {NUM: {name: 'NUM', value: 5}},
        }),
    };
    const stage = {
        id: 'stage',
        isStage: true,
        variables: {
            g1: {id: 'g1', name: 'global', type: '', isCloud: false},
            b1: {id: 'b1', name: 'msg', type: 'broadcast_msg', isCloud: true},
        },
        comments: {},
        blocks: {_blocks: {}, _scripts: []},
    };
    const target = {
        id: 'sprite',
        isStage: false,
        variables: {l1: {id: 'l1', name: 'local', type: '', isCloud: false}},
        comments: {
            c1: {id: 'c1', blockId: null, text: 'note', x: 1, y: 2, width: 160, height: 80, minimized: false},
            c2: {id: 'c2', blockId: 'root', text: 'attached', x: 3, y: 4, width: 100, height: 50, minimized: true},
        },
        blocks: {_blocks: blocks, _scripts: ['root']},
    };
    const vm = {
        editingTarget: target,
        runtime: {getTargetForStage: () => stage},
    };
    return vm;
}

describe('workspace binary encoder', () => {
    it('writes variables, standalone/block comments, roots, links, fields and mutations', () => {
        const vm = fixture();
        const payload = encodeWorkspaceBinary(vm);
        const decoded = decode(payload);
        const frame = frameWorkspaceBinary('sprite', payload);
        assert.equal(frame[0], TAG_WORKSPACE_BINARY);
        assert.equal(payload[0], 0x31);
        assert.equal(payload[1], 0x42);
        assert.equal(payload[2], 0x57);
        assert.equal(payload[3], 0x52);
        assert.equal(decoded.magic, 0x52574231);

        assert.deepEqual(decoded.variables, [
            {id: 'g1', name: 'global', type: '', flags: 0},
            {id: 'b1', name: 'msg', type: 'broadcast_msg', flags: 2},
            {id: 'l1', name: 'local', type: '', flags: 1},
        ]);
        assert.deepEqual(decoded.comments, [
            {id: 'c1', blockId: null, text: 'note', x: 1, y: 2, width: 160, height: 80, minimized: 0},
            {id: 'c2', blockId: 'root', text: 'attached', x: 3, y: 4, width: 100, height: 50, minimized: 1},
        ]);
        assert.deepEqual(decoded.roots, ['root']);

        assert.deepEqual(decoded.blocks.map(block => [block.id, block.opcode, block.x, block.y]), [
            ['root', 'event_whenflagclicked', 12, 34],
            ['move', 'motion_movesteps', 0, 0],
            ['num', 'math_number', 0, 0],
        ]);
        const [root, move, num] = decoded.blocks;
        assert.equal(root.next, 'move');
        assert.equal(root.flags, 2);
        assert.equal(move.flags, 4);
        assert.equal(move.next, null);
        assert.deepEqual(move.fields, [{name: 'STEPS', value: '10', id: null, variableType: null}]);
        assert.deepEqual(move.inputs, [{name: 'STEPS', active: null, shadow: 'num', isStatement: 0}]);
        assert.equal(num.flags, 1);
        assert.deepEqual(num.fields, [{name: 'NUM', value: '5', id: null, variableType: null}]);
        assert.deepEqual(move.mutation, {
            tagName: 'mutation',
            attrs: {proccode: 'go', argumentids: '["a"]'},
            extra: '',
            children: [],
        });
        // Repeated strings are interned once.
        assert.equal(decoded.strings.filter(value => value === 'root').length, 1);
    });

    it('drops dangling input references the same way as the guarded walk', () => {
        const stage = {
            id: 'stage',
            isStage: true,
            variables: {},
            comments: {},
            blocks: {_blocks: {}, _scripts: []},
        };
        const target = {
            id: 'sprite',
            isStage: false,
            variables: {},
            comments: {},
            blocks: {
                _blocks: {
                    only: {
                        id: 'only',
                        opcode: 'looks_say',
                        topLevel: true,
                        x: 0,
                        y: 0,
                        inputs: {MESSAGE: {name: 'MESSAGE', block: 'missing', shadow: 'missing-shadow'}},
                        fields: {},
                    },
                },
                _scripts: ['only'],
            },
        };
        const decoded = decode(encodeWorkspaceBinary({
            editingTarget: target,
            runtime: {getTargetForStage: () => stage},
        }));
        assert.equal(decoded.blocks.length, 1);
        assert.deepEqual(decoded.blocks[0].inputs,
            [{name: 'MESSAGE', active: null, shadow: null, isStatement: 0}]);
    });
});
