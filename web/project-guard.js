// SPDX-License-Identifier: GPL-3.0-only
//
// Correctness checks for untrusted project input: duplicated archive entries and the
// single-owner block-graph walk (shared blocks, cycles and orphan cycles).
//
// Why the block-graph walk exists
// -------------------------------
// Scratch project #700594743 ("多分1000405ブロックある。") is a 77.8 KB `project.json` with only
// 1,413 block records, but several blocks' `next` pointers share the same tail. Walking that
// graph the way `scratch-vm`'s `blocks.toXML()` does (recursively, without ownership tracking)
// materializes 998,471 block copies and needs 470M+ duplicate-id checks. TurboWarp's web player
// opens it in ~2 s because a player never builds a block workspace; an editor that eagerly
// serializes the workspace hangs instead.
//
// So FastWarp:
//   1. never materializes a workspace outside editor mode (web/events.js, web/host.js, and
//      crates/rw-native-runtime/js/host.js), and
//   2. walks the graph iteratively and refuses broken graphs (shared blocks and loops) before
//      any heavy work, visiting each block record at most once.
//
// No imports, so `web/tests/project-guard.test.mjs` can load it directly in Node.

/** Raised for input that must not be loaded. The caller shows "Could not load project: <message>". */
export class ProjectRejected extends Error {
    constructor(message) {
        super(message);
        this.name = 'ProjectRejected';
    }
}

export const BLOCK_SHARED_MESSAGE = 'A block belongs to more than one script.';
export const BLOCK_CYCLE_MESSAGE = 'Project contains a loop in its scripts.';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const textDecoder = new TextDecoder('utf-8');

/** Serialized SB3 input descriptor kinds that name a block id (`sb3.js:57-99`). */
const INPUT_SAME_BLOCK_SHADOW = 1;
const INPUT_BLOCK_NO_SHADOW = 2;
const INPUT_DIFF_BLOCK_SHADOW = 3;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** Yield one macrotask so the browser can paint between load stages. */
export function yieldToBrowser() {
    return new Promise(resolve => {
        if (typeof setTimeout === 'function') setTimeout(resolve, 0);
        else resolve();
    });
}

function asBytes(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
}

export function isSvgName(name) {
    return /\.svg$/i.test(String(name));
}

export function isProjectJsonName(name) {
    return /^([^/]*\/)?project\.json$/.test(String(name));
}

/** A `.sprite3` archive's `sprite.json` (no directory prefix, per `vm.addSprite`). */
export function isSpriteJsonName(name) {
    return String(name) === 'sprite.json';
}

/** `project.json` / `sprite.json` — the JSON a ZIP entry index picks between. */
export function isArchiveJsonName(name) {
    return isProjectJsonName(name) || isSpriteJsonName(name);
}

/**
 * Names a ZIP may not repeat. `JSZip` (and the VM's `zip.file(name)` lookups) keep the *last*
 * entry of a duplicated path while a central-directory scan may keep the first, so two entries
 * named `project.json` let an attacker show the guard a benign file and the VM a malicious one
 * (bug #37). Case-insensitive comparison catches the same trick spelled `PROJECT.JSON`.
 */
export function duplicateEntryNames(entries) {
    const seen = new Set();
    const duplicates = [];
    for (const entry of entries) {
        const key = String(entry.name).toLowerCase();
        if (seen.has(key)) {
            if (!duplicates.includes(entry.name)) duplicates.push(entry.name);
        } else {
            seen.add(key);
        }
    }
    return duplicates;
}

/**
 * Throws when an archive repeats any entry name, or carries more than one entry that matches the
 * `project.json` / `sprite.json` pattern.
 *
 * The second case is the real bypass: `dir/project.json` + `project.json` have distinct names, but
 * scratch-parser's `unzip.js` picks the *first* regex match (`zip.file(/^([^/]*\/)?project\.json$/)[0]`)
 * while `fast-sb3.js`'s `entries.get('project.json')` picks the root file — so the guard reads a
 * benign `{}` and the VM reads the malicious `dir/project.json` (bug #37).
 */
export function guardDuplicateEntries(entries) {
    const duplicates = duplicateEntryNames(entries);
    if (duplicates.length > 0) {
        throw new ProjectRejected(
            `The archive contains more than one '${duplicates[0]}' entry.`,
        );
    }
    if (entries.filter(entry => isProjectJsonName(entry.name)).length > 1) {
        throw new ProjectRejected('The archive contains more than one project.json.');
    }
    if (entries.filter(entry => /^([^/]*\/)?sprite\.json$/.test(String(entry.name))).length > 1) {
        throw new ProjectRejected('The archive contains more than one sprite.json.');
    }
}

function isBlockRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Scan a ZIP central directory without inflating anything.
 * Returns `null` for input that is not a ZIP archive, which lets the caller fall back.
 */
export function scanZipEntries(bytes) {
    const len = bytes.byteLength;
    if (len < 22) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, len);
    let eocd = -1;
    const minPos = Math.max(0, len - 22 - 65535);
    for (let pos = len - 22; pos >= minPos; pos--) {
        if (view.getUint32(pos, true) === EOCD_SIG) {
            const commentLen = view.getUint16(pos + 20, true);
            if (pos + 22 + commentLen === len) {
                eocd = pos;
                break;
            }
        }
    }
    if (eocd < 0) return null;
    const entryCount = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        return {zip64: true, entries: [], totalUncompressed: 0};
    }
    if (cdOffset + cdSize > len) return null;
    const entries = [];
    let totalUncompressed = 0;
    let pos = cdOffset;
    for (let i = 0; i < entryCount; i++) {
        if (pos + 46 > len || view.getUint32(pos, true) !== CD_SIG) return null;
        const method = view.getUint16(pos + 10, true);
        const compSize = view.getUint32(pos + 20, true);
        const uncompSize = view.getUint32(pos + 24, true);
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        if (compSize === 0xffffffff || uncompSize === 0xffffffff) {
            return {zip64: true, entries: [], totalUncompressed: 0};
        }
        const nameStart = pos + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > len) return null;
        const localOffset = view.getUint32(pos + 42, true);
        if (localOffset === 0xffffffff) {
            return {zip64: true, entries: [], totalUncompressed: 0};
        }
        entries.push({
            name: textDecoder.decode(bytes.subarray(nameStart, nameEnd)),
            method,
            compSize,
            uncompSize,
            // Kept so the fast SB3 loader can inflate the same entries without a second scan.
            localOffset,
        });
        totalUncompressed += uncompSize;
        pos = nameEnd + extraLen + commentLen;
    }
    return {zip64: false, entries, totalUncompressed};
}

/**
 * Check raw project input before any parse or inflation.
 *
 * Only duplicated archive entries are rejected here (bug #37). The block-graph walk happens
 * later, in [`guardProjectJson`], and only in editor mode.
 *
 * @returns {{kind: 'json'|'object'|'bare'|'zip'|'unknown', entries: Array|null}}
 * @throws {ProjectRejected}
 */
export function guardProjectInput(data) {
    if (typeof data === 'string') {
        // Bare serialized `project.json` (some `?project_url=` targets serve this).
        return {kind: 'json', entries: null};
    }
    if (data && typeof data === 'object' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        // Already-parsed JSON (the bundled default project).
        return {kind: 'object', entries: null};
    }
    const bytes = asBytes(data);
    if (!bytes) return {kind: 'unknown', entries: null};
    // ZIP magic "PK" (local file header, or an empty archive's EOCD).
    const isZip = bytes.byteLength >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (!isZip) {
        // SB1/SB2 or a bare `project.json` body.
        return {kind: 'bare', entries: null};
    }
    const scan = scanZipEntries(bytes);
    if (!scan) return {kind: 'zip', entries: null};
    if (scan.zip64) {
        // Leave ZIP64 archives to the JSZip fallback; they cannot be pre-scanned here.
        return {kind: 'zip', entries: null};
    }
    // A repeated path lets the guard read one entry while JSZip/scratch-vm reads another
    // (bug #37): reject the archive before either side picks a winner.
    guardDuplicateEntries(scan.entries);
    return {kind: 'zip', entries: scan.entries};
}

/**
 * Child block ids of one record, for both the serialized SB3 shape
 * (`{next, inputs: {NAME: [kind, id, shadowId?]}}`) and scratch-vm's hydrated shape
 * (`{next, inputs: {NAME: {name, block, shadow}}}`), which differ only in the nesting.
 */
function inputRefs(block) {
    const refs = [];
    const inputs = block.inputs;
    if (!inputs || typeof inputs !== 'object') return refs;
    for (const key in inputs) {
        if (!hasOwn(inputs, key)) continue;
        const input = inputs[key];
        if (Array.isArray(input)) {
            // Kinds 1..3 name block ids when the slot is a string. A nested primitive
            // (`[1, [4, '0']]`) is not an id.
            const kind = input[0];
            if (kind === INPUT_SAME_BLOCK_SHADOW || kind === INPUT_BLOCK_NO_SHADOW) {
                if (typeof input[1] === 'string') refs.push(input[1]);
            } else if (kind === INPUT_DIFF_BLOCK_SHADOW) {
                if (typeof input[1] === 'string') refs.push(input[1]);
                if (typeof input[2] === 'string' && input[2] !== input[1]) refs.push(input[2]);
            }
        } else if (input && typeof input === 'object') {
            if (typeof input.block === 'string') refs.push(input.block);
            if (typeof input.shadow === 'string' && input.shadow !== input.block) {
                refs.push(input.shadow);
            }
        }
    }
    return refs;
}

/**
 * Walk a block graph iteratively, enforcing single ownership.
 *
 * `owned` visits each record at most once, so a shared-suffix DAG is rejected on the first
 * second reference instead of expanding exponentially: `#700594743` fails after ~1,413 steps
 * (well under a millisecond) rather than materializing 998,471 copies. A block that is still on
 * the current walk path when it is referenced again is a cycle; any other repeat means the block
 * belongs to two parents ("A block belongs to more than one script.").
 *
 * Returns the pre-order list of reachable block ids (roots first, inputs before `next`) matching
 * `scratch-vm/src/engine/blocks.js:1171-1260` (`toXML`) traversal order, so callers can encode in
 * one linear pass.
 *
 * @throws {ProjectRejected}
 */
export function traverseBlockGraph(blocksMap, roots) {
    const owned = new Set();
    const onChain = new Set();
    const order = [];
    const stack = [];
    for (let i = roots.length - 1; i >= 0; i--) {
        stack.push({id: roots[i], exit: false});
    }
    while (stack.length > 0) {
        const frame = stack.pop();
        if (frame.exit) {
            onChain.delete(frame.id);
            continue;
        }
        const id = frame.id;
        if (typeof id !== 'string') continue;
        if (!isBlockRecord(blocksMap[id])) {
            // `scratch-vm` tolerates dangling ids (`blocks.js:1188-1190`); so do we.
            continue;
        }
        if (owned.has(id)) {
            throw new ProjectRejected(
                onChain.has(id) ? BLOCK_CYCLE_MESSAGE : BLOCK_SHARED_MESSAGE);
        }
        owned.add(id);
        onChain.add(id);
        order.push(id);
        // The exit marker pops the id after every child of this frame is finished.
        stack.push({id, exit: true});
        const block = blocksMap[id];
        const children = [];
        for (const ref of inputRefs(block)) {
            children.push({id: ref, exit: false});
        }
        if (typeof block.next === 'string') {
            // A `next` chain is walked iteratively like any other edge.
            children.push({id: block.next, exit: false});
        }
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    return {order, blocks: owned.size};
}

function targetBlockRoots(blocksMap) {
    const roots = [];
    for (const id in blocksMap) {
        if (!hasOwn(blocksMap, id)) continue;
        const block = blocksMap[id];
        if (isBlockRecord(block) && block.topLevel) roots.push(id);
    }
    return roots;
}

/**
 * Reject a `next`/input cycle that no `topLevel` root reaches.
 *
 * `traverseBlockGraph` walks only from the script roots, so two orphan records pointing at each
 * other (`a.next = b`, `b.next = a`, neither `topLevel`) slipped through: scratch-vm installs
 * both and any later stack walk that starts from an orphan spins forever (bug #39). This pass
 * visits every remaining record with an explicit stack and an on-path set, so it stays linear and
 * non-recursive. Throws only for cycles; a shared orphan is left alone like before.
 */
export function assertNoOrphanCycles(blocksMap, visited) {
    const done = visited ?? new Set();
    for (const start in blocksMap) {
        if (!hasOwn(blocksMap, start)) continue;
        if (done.has(start) || !isBlockRecord(blocksMap[start])) continue;
        const onPath = new Set();
        const stack = [{id: start, exit: false}];
        while (stack.length > 0) {
            const frame = stack.pop();
            const id = frame.id;
            if (frame.exit) {
                onPath.delete(id);
                continue;
            }
            if (typeof id !== 'string' || !isBlockRecord(blocksMap[id])) continue;
            if (onPath.has(id)) {
                throw new ProjectRejected(BLOCK_CYCLE_MESSAGE);
            }
            if (done.has(id)) continue;
            done.add(id);
            onPath.add(id);
            stack.push({id, exit: true});
            const block = blocksMap[id];
            if (typeof block.next === 'string') {
                stack.push({id: block.next, exit: false});
            }
            for (const ref of inputRefs(block)) {
                stack.push({id: ref, exit: false});
            }
        }
    }
}

/**
 * Validate the block graph of one `project.json` target or one `sprite.json`.
 * Returns the reachable block count.
 *
 * @throws {ProjectRejected}
 */
function guardTarget(target, validateBlocks) {
    if (!target || typeof target !== 'object') return 0;
    const blocks = target.blocks;
    if (!isBlockRecord(blocks)) return 0;
    if (!validateBlocks) return 0;
    const walk = traverseBlockGraph(blocks, targetBlockRoots(blocks));
    // Orphans are not reached from a script root; catch the ones that form a loop.
    assertNoOrphanCycles(blocks, new Set(walk.order));
    return walk.blocks;
}

/**
 * Validate a `.sprite3`'s `sprite.json` block graph (cycles and shared blocks).
 *
 * `vm.addSprite` (scratch-parser `unzip.js`, then `sb3.deserialize`) applied none of the
 * `project.json` checks, so a cyclic script could enter the project through a sprite (bug #50).
 *
 * @throws {ProjectRejected}
 */
export function guardSpriteJson(spriteJson, options = {}) {
    const validateBlocks = options.validateBlocks ?? true;
    if (!spriteJson || typeof spriteJson !== 'object' || Array.isArray(spriteJson)) {
        return {blocks: 0};
    }
    return {blocks: guardTarget(spriteJson, validateBlocks)};
}

/**
 * Validate every target's block graph on a parsed `project.json` when `validateBlocks` is set
 * (editor mode). Player mode skips the walk.
 *
 * @throws {ProjectRejected} with a message for the invalid-project dialog.
 */
export function guardProjectJson(projectJson, options = {}) {
    const validateBlocks = options.validateBlocks ?? true;
    if (!projectJson || typeof projectJson !== 'object') return {targets: 0, blocks: 0};
    const targets = projectJson.targets;
    if (!Array.isArray(targets)) return {targets: 0, blocks: 0};
    let totalBlocks = 0;
    for (const target of targets) {
        totalBlocks += guardTarget(target, validateBlocks);
    }
    return {targets: targets.length, blocks: totalBlocks};
}
