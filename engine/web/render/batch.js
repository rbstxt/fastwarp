// MPL-2.0. The batch of pictures is put together in the runtime (rt_batch in rt.blood). This keeps the tables it reads,
// does what only a browser can (textures, looking at pixels), and carries out the short list of commands it leaves.
import {findCover, proveSolid} from './cover.js';

// As in rt.blood.
const HEADER = 576, CMDS = 6, SOLIDS = 7, COVERED = 10, EXAMINED = 11, GENERATION = 12, TIME = 14, FRAME = 15, LINES = 16, RESUME = 17,
    ANSWER = 18, NO_COVER = 19, PROVE = 20, HIDING = 21, MOST = 22, COSTUMES = 23, COSTUME_COUNT = 24, VARIANTS = 25, HOLDERS = 26, INSTANCES = 27,
    SOLID = 28, LIST = 29, STAGE = 30, WHOLE = 32, UNIT = 36, READY = 368, WANT = 432, ANY_WANTED = 127,
    SPLIT_AREA = 128, SPLIT_PICTURES = 130, SCALE = 132; // byte offsets 512/520/528 in rt.blood
const COSTUME_BYTES = 128, VARIANT_BYTES = 48, HOLDER_BYTES = 12, COVER_BYTES = 512, INSTANCE_BYTES = 128;
const LIST_BYTES = 1024 * 12, SOLID_BYTES = 4096 * 48;
const MOST_INSTANCES = 8192, FIRST_INSTANCES = 1024;
const NEED_FLUSH = 1, NEED_VARIANT = 2;
const EXISTS = 1, BITMAP = 2, NO_COVER_EVER = 4, SMALL = 8;
const MOST_COVER_SVG_LENGTH = 65536;
export const UNITS = 14;
const NONE = 0xffffffff;
export const PEN = 0; // the holder that is the pen layer
// High feature bits in a draw command. SINGLE names the existing one-texture shader in index.js;
// SEPARATE is a control bit from rt.blood, never a shader define.
const SINGLE = 32, SEPARATE = 64, MULTI_TEXTURE = 128;

export class Batch {
    constructor (renderer, rt) {
        this.renderer = renderer;
        this.rt = rt;
        this.at = rt.rt_alloc(HEADER) >>> 0;
        this.textures = [null];
        this.freeHolders = [];
        this.variantCount = 0;
        this.freeVariants = [];
        this.variantObjects = [];
        this.room = {[COSTUMES]: 0, [VARIANTS]: 0, [HOLDERS]: 0};
        const list = rt.rt_alloc(LIST_BYTES) >>> 0, instances = rt.rt_alloc(FIRST_INSTANCES * INSTANCE_BYTES) >>> 0;
        const {u32, f32, f64} = this._views(), h = this.at >>> 2;
        u32[h + LIST] = list;
        u32[h + INSTANCES] = instances;
        u32[h + MOST] = FIRST_INSTANCES;
        u32[h + GENERATION] = 1;
        f32[h + WHOLE + 2] = f32[h + WHOLE + 3] = 1;
        f64[(this.at + (SPLIT_AREA * 4)) >>> 3] = 0;
        u32[h + SPLIT_PICTURES] = 0;
        f64[(this.at + (SCALE * 4)) >>> 3] = 1;
        for (let i = 0; i < UNITS; i++) u32[h + UNIT + (i * 4)] = NONE;
        this._grow(HOLDERS, 64, HOLDER_BYTES);
        this._grow(VARIANTS, 64, VARIANT_BYTES);
        this._holder(PEN);
        renderer.instancePrograms.forEach((entry, features) => { if (entry && entry.ready) this.programReady(features); });
        const store = this.store = renderer.costumes;
        store.batch = this;
        for (const costume of store.costumes) if (costume) this.costume(costume);
        for (const holder of store.holders) for (const variant of holder.variants) this.variant(variant);
    }

    _views () { return this.renderer._memoryViews(this.rt.memory); }

    // Makes the table at header word `slot` hold at least `count` records.
    _grow (slot, count, bytes) {
        const had = this.room[slot];
        if (count <= had) return;
        const room = Math.max(count, had * 2, 64), at = this.rt.rt_alloc(room * bytes) >>> 0;
        if (!at) throw new Error('no memory for the list of pictures');
        const {u8, u32} = this._views(), h = (this.at >>> 2) + slot, old = u32[h];
        if (old) {
            u8.copyWithin(at, old, old + (had * bytes));
            this.rt.rt_free(old);
        }
        u32[h] = at;
        this.room[slot] = room;
    }

    _holder (id) {
        this._grow(HOLDERS, id + 1, HOLDER_BYTES);
        const {u32} = this._views();
        u32.set([0, NONE, NONE], (u32[(this.at >>> 2) + HOLDERS] + (id * HOLDER_BYTES)) >>> 2);
    }

    /** A costume was added to the store, or what is known about it changed. */
    costume (costume) {
        const {id} = costume;
        this._grow(COSTUMES, id + 1, COSTUME_BYTES);
        const {u32} = this._views(), h = this.at >>> 2, at = (u32[h + COSTUMES] + (id * COSTUME_BYTES)) >>> 2;
        if (id >= u32[h + COSTUME_COUNT]) u32[h + COSTUME_COUNT] = id + 1;
        u32[at] = EXISTS | (costume.type === 'bitmap' ? BITMAP : 0) | (costume.noCover ? NO_COVER_EVER : 0) |
            (costume.type === 'bitmap' && costume.pixelWidth * costume.pixelHeight <= 65536 ? SMALL : 0);
        u32[at + 1] = costume.maxLevel || 0;
        if (costume.cover) this.cover(costume);
    }

    _costumeAt (costume) { return (this._views().u32[(this.at >>> 2) + COSTUMES] + (costume.id * COSTUME_BYTES)) >>> 2; }

    /** What findCover() found, for the runtime to choose parts from. */
    cover (costume) {
        if (!(costume.id < this.room[COSTUMES])) return; // told again once the costume is in the store
        const {cover} = costume, at = this.rt.rt_alloc(COVER_BYTES) >>> 0;
        if (!at) return;
        const {u32, f64} = this._views(), w = at >>> 2, d = at >>> 3;
        u32[w] = cover.box.length ? 1 : 0;
        if (cover.color) {
            u32[w + 1] = 1;
            f64.set(cover.color, d + 1);
        }
        f64.set(cover.box, d + 4);
        this._rows(cover.filled, w + 36);
        this._rows(cover.opaque, w + 52);
        this.rt.rt_cover_make(at, costume.type === 'bitmap' ? 1 : 0);
        const slot = this._costumeAt(costume) + 3, views = this._views();
        if (views.u32[slot]) this.rt.rt_cover_free(views.u32[slot]);
        views.u32[slot] = at;
    }

    // 16 by 16 marks, one word a row
    _rows (marks, at) {
        if (!marks) return;
        const {u32} = this._views();
        for (let y = 0; y < 16; y++) {
            let row = 0;
            for (let x = 0; x < 16; x++) if (marks[(y * 16) + x]) row |= 1 << x;
            u32[at + y] = row;
        }
    }

    /** A costume has a texture in one more size. */
    variant (variant) {
        const {holder, costume} = variant;
        if (holder.id === undefined) {
            holder.id = this.freeHolders.pop() ?? this.textures.length;
            this.textures[holder.id] = holder.texture;
            this._holder(holder.id);
        }
        variant.id = this.freeVariants.pop() ?? this.variantCount++;
        this.variantObjects[variant.id] = variant;
        this._grow(VARIANTS, variant.id + 1, VARIANT_BYTES);
        const {u32, f32} = this._views(), at = (u32[(this.at >>> 2) + VARIANTS] + (variant.id * VARIANT_BYTES)) >>> 2;
        f32.set([variant.u, variant.v, variant.uw, variant.vh, variant.u0, variant.v0, variant.u1, variant.v1], at);
        u32[at + 8] = holder.id;
        f32[at + 9] = variant.inAtlas ? variant.textureWidth : 0;
        f32[at + 10] = Math.max(variant.uw * variant.textureWidth, variant.vh * variant.textureHeight);
        if (costume.id < this.room[COSTUMES] && variant.level < 16) u32[this._costumeAt(costume) + 16 + variant.level] = variant.id + 1;
    }

    /** Copies when each texture was last drawn to where the store looks before it lets some go. */
    tellUse () {
        const {u32} = this._views(), at = u32[(this.at >>> 2) + HOLDERS] >>> 2;
        for (const holder of this.store.holders) {
            if (holder.id !== undefined) holder.lastUse = Math.max(holder.lastUse, u32[at + (holder.id * 3)]);
        }
    }

    /** A texture is about to go, with every picture on it. */
    drop (holder) {
        if (holder.id === undefined) return;
        const {u32} = this._views();
        for (const variant of holder.variants) {
            variant.dropped = true;
            this.renderer._dropSparseVariant?.(variant);
            const {costume} = variant;
            if (costume.id < this.room[COSTUMES] && variant.level < 16) {
                const at = this._costumeAt(costume) + 16 + variant.level;
                if (u32[at] === variant.id + 1) u32[at] = 0;
            }
            if (this.variantObjects[variant.id] === variant) this.variantObjects[variant.id] = undefined;
            this.freeVariants.push(variant.id);
        }
        this.unbind(holder.id);
        this.textures[holder.id] = null;
        this.freeHolders.push(holder.id);
        holder.id = undefined;
    }

    /** Takes a texture off every unit: before it is deleted, or drawn into. */
    unbind (id) {
        const {u32} = this._views();
        for (let i = 0, at = (this.at >>> 2) + UNIT; i < UNITS; i++, at += 4) {
            if (u32[at] !== id) continue;
            u32[at] = NONE;
            this.renderer._clearUnit(i);
        }
    }

    programReady (features) { this._views().u8[this.at + READY + features] = 1; }

    /** The context went, with the pen layer and the programs; the store tells about its own textures. */
    forgetGL () {
        this.unbind(PEN);
        this._views().u8.fill(0, this.at + READY, this.at + WANT);
        this.rt.rt_batch_next(this.at);
    }

    /** A new frame: what is counted per frame starts again. */
    frame (time) {
        const {u32} = this._views(), h = this.at >>> 2;
        u32[h + FRAME]++;
        u32[h + EXAMINED] = 0;
        u32[h + 5] = 0; // changes of program
        u32[h + TIME] = time;
    }

    /** Puts records of rt_sprites_prep (96 bytes) or rt_pen_prep_stamps (80) into the batch. True if a picture is still loading. */
    add (records, from, to, stride) {
        if (from >= to) return false;
        const {rt, renderer, store} = this, h = this.at >>> 2;
        let v = this._views(), waiting = false;
        v.u32[h + TIME] = store.time;
        v.u32[h + LINES] = renderer.drawStats.lines;
        v.f64[(this.at + (STAGE * 4)) >>> 3] = renderer.stageWidth * renderer.stageHeight;
        const canvas = renderer.canvas || {width: renderer.stageWidth, height: renderer.stageHeight};
        const scaleX = canvas.width / renderer.stageWidth, scaleY = canvas.height / renderer.stageHeight;
        v.f64[(this.at + (SCALE * 4)) >>> 3] = scaleX > 0 && scaleY > 0 ? scaleX * scaleY : 1;
        for (let at = from, need; (need = rt.rt_batch(this.at, records, at, to, stride)) !== 0;) {
            v = this._views();
            at = v.u32[h + RESUME];
            if (need === NEED_FLUSH) {
                this.draw();
                this._widen();
                continue;
            }
            const o = records + (at * stride), costume = store.costumes[v.u32[(o + 56) >>> 2]];
            if (need === NEED_VARIANT) {
                const sprite = stride === 96;
                const variant = store.variantFor(costume, sprite ? v.f64[(o + 80) >>> 3] : v.f32[(o + 64) >>> 2], sprite ? v.f64[(o + 88) >>> 3] : v.f32[(o + 68) >>> 2]);
                if (!variant && costume.imageLoaded === false) waiting = true;
                this._views().u32[h + ANSWER] = variant ? variant.id + 1 : NONE;
            } else if (!this._examine(costume)) {
                this._views().u32[h + NO_COVER] = at + 1;
            }
        }
        v = this._views();
        v.u32[h + NO_COVER] = 0;
        if (v.u32[h + PROVE]) {
            const costume = store.costumes[v.u32[h + PROVE] - 1];
            v.u32[h + PROVE] = 0;
            proveSolid(costume);
            const cover = this._views().u32[this._costumeAt(costume) + 3];
            this._rows(costume.cover.opaque, (cover >>> 2) + 52);
            rt.rt_cover_solid(cover);
        }
        return waiting;
    }

    // Reading a costume's pixels only pays once it alone covers the stage several times in a frame, which the runtime counts.
    // Large pictures are first offered to the renderer's asynchronous GPU grid test. Until that answer
    // arrives there is no cover, so the runtime keeps drawing the whole picture; the CPU scan below
    // remains for small bitmaps whose pixels are already in memory and for variants the GPU cannot use.
    _examine (costume) {
        const {silhouette} = costume, h = this.at >>> 2, {u32} = this._views();
        const cheap = costume.type === 'bitmap' && silhouette && !silhouette._lazyData && silhouette._colorData &&
            costume.pixelWidth * costume.pixelHeight <= 65536;
        if (!cheap) {
            if (u32[h + EXAMINED]) return false;
            u32[h + EXAMINED] = 1;
            const answer = u32[h + ANSWER], variant = answer && answer !== NONE ? this.variantObjects[answer - 1] : null;
            if (this.renderer._askSparseCover?.(costume, variant)) return false;
            if (costume.type === 'svg' && !costume.photo && costume.sourceSize > MOST_COVER_SVG_LENGTH) {
                costume.noCover = true;
                this._views().u32[this._costumeAt(costume)] |= NO_COVER_EVER;
                return false;
            }
        }
        costume.cover = findCover(costume);
        this.cover(costume);
        return this._views().u32[this._costumeAt(costume) + 3] !== 0;
    }

    // A scene with many pictures gets room for all of them in one draw.
    _widen () {
        const h = this.at >>> 2, had = this._views().u32[h + MOST];
        if (had >= MOST_INSTANCES) return;
        const at = this.rt.rt_alloc(had * 2 * INSTANCE_BYTES) >>> 0;
        if (!at) return;
        const {u32} = this._views();
        this.rt.rt_free(u32[h + INSTANCES]);
        u32[h + INSTANCES] = at;
        u32[h + MOST] = had * 2;
    }

    /** The one-texture program, once it can be used without stopping the frame; null while it compiles. */
    _separateProgram (features) {
        const wanted = features | SINGLE, {renderer} = this;
        if (!renderer.parallelCompile) return wanted;
        return renderer._programFor(wanted, features) === wanted ? wanted : null;
    }

    /** Draws one batch range in order, joining only neighboring pictures that share a texture unit. */
    _drawSeparate (features, first, count) {
        const {renderer} = this, {u32, f32} = this._views();
        const instances = u32[(this.at >>> 2) + INSTANCES] >>> 2, end = first + count;
        let runFirst = first, unit = Math.round(f32[instances + (first * 32) + 20]);
        for (let i = first + 1; i < end; i++) {
            const next = Math.round(f32[instances + (i * 32) + 20]);
            if (next === unit) continue;
            renderer._drawInstances(features, unit, runFirst, i - runFirst);
            runFirst = i;
            unit = next;
        }
        renderer._drawInstances(features, unit, runFirst, end - runFirst);
    }

    /** Puts the pen layer into the batch. */
    addLayer (width, height, texelX, texelY, nearest) {
        this.textures[PEN] = this.renderer.penTexture;
        if (!this.rt.rt_batch_layer(this.at, width, height, texelX, texelY, nearest ? 1 : 0)) return;
        this.draw();
        this.rt.rt_batch_layer(this.at, width, height, texelX, texelY, nearest ? 1 : 0);
    }

    /** Draws everything that waits. */
    draw () {
        const count = this.rt.rt_batch_end(this.at);
        if (!count) return;
        const {renderer} = this, {gl} = renderer, {u32, f32, u8} = this._views(), h = this.at >>> 2;
        const hiding = u32[h + HIDING] !== 0;
        if (hiding) renderer._drawSolids(f32, u32[h + SOLID] >>> 2, u32[h + SOLIDS]);
        gl.bindBuffer(gl.ARRAY_BUFFER, renderer.instanceBuffer);
        // Only what this draw uses: a buffer of full size costs megabytes on every call.
        gl.bufferData(gl.ARRAY_BUFFER, f32, gl.STREAM_DRAW, u32[h + INSTANCES] >>> 2, count * (INSTANCE_BYTES / 4));
        for (let at = u32[h + LIST] >>> 2, end = at + (u32[h + CMDS] * 3); at < end; at += 3) {
            const word = u32[at], a = (word >>> 8) & 255, b = word >>> 16;
            if ((word & 255) === 1) {
                const features = a & ~(SEPARATE | MULTI_TEXTURE), first = u32[at + 1], count = u32[at + 2];
                if ((a & SEPARATE) !== 0 && count > 1 && (features & SINGLE) === 0) {
                    const separate = this._separateProgram(features);
                    if (separate !== null) {
                        this._drawSeparate(separate, first, count);
                        continue;
                    }
                }
                renderer._drawInstances(features, b, first, count);
            } else renderer._bindUnit(a, this.textures[u32[at + 1]], b !== 0);
        }
        if (hiding) {
            gl.depthMask(true);
            gl.disable(gl.DEPTH_TEST);
        }
        if (u32[h + ANY_WANTED]) {
            u32[h + ANY_WANTED] = 0;
            for (let at = this.at + WANT, i = 0; i < 64; i++) {
                if (!u8[at + i]) continue;
                u8[at + i] = 0;
                if (renderer.parallelCompile) renderer._programFor(i);
            }
        }
        this.rt.rt_batch_next(this.at);
        if (u32[h + COVERED] && !u32[h + SOLID]) {
            const at = this.rt.rt_alloc(SOLID_BYTES) >>> 0;
            this._views().u32[h + SOLID] = at;
        }
    }

    release () {
        const {rt} = this, h = this.at >>> 2, {u32} = this._views();
        for (let i = 0, at = (u32[h + COSTUMES] >>> 2) + 3; i < u32[h + COSTUME_COUNT]; i++, at += COSTUME_BYTES / 4) if (u32[at]) rt.rt_cover_free(u32[at]);
        for (const slot of [COSTUMES, VARIANTS, HOLDERS, INSTANCES, SOLID, LIST]) if (u32[h + slot]) rt.rt_free(u32[h + slot]);
        rt.rt_free(this.at);
        if (this.store.batch === this) this.store.batch = null;
        for (const holder of this.store.holders) holder.id = undefined;
        this.textures.length = 0;
        this.variantObjects.length = 0;
    }
}
