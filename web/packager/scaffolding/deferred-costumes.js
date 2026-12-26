// SPDX-License-Identifier: GPL-3.0-only
//
// While a packaged export is expected to draw on the compiled engine, scratch-vm's costume
// loading (asset reads, SVG parsing, bitmap decoding and skins) is not needed: the engine
// loads its own copies. Defer it until scratch-vm actually takes over or something asks the
// renderer for skins. The engine path never waits for this.

export class DeferredCostumes {
    constructor (runtime, renderer) {
        this.runtime = runtime;
        this.renderer = renderer;
        this.tasks = new Map();
        this.nextSkinId = -1;
        this.deferring = false;
        this.materializing = null;
        this.materialized = false;
        this.original = {};
        this.wrapped = false;
        runtime.on('RUNTIME_DISPOSED', () => this.tasks.clear());
    }

    get pending () {
        return this.deferring && (this.tasks.size > 0 || this.materializing !== null);
    }

    begin () {
        if (this.deferring || this.materialized) return;
        this.deferring = true;
        this.runtime.deferCostumeLoading = (md5ext, costume, runtime, optVersion, run) => {
            const name = String(md5ext);
            const dot = name.lastIndexOf('.');
            if (dot >= 0) costume.dataFormat = name.slice(dot + 1).toLowerCase();
            const skinId = this.nextSkinId--;
            costume.skinId = skinId;
            costume.size = [0, 0];
            this.tasks.set(skinId, {costume, run});
            return Promise.resolve(costume);
        };
        this._wrap();
    }

    materialize () {
        if (this.materializing) return this.materializing;
        this.runtime.deferCostumeLoading = null;
        if (!this.tasks.size) {
            this.deferring = false;
            this.materialized = true;
            return Promise.resolve();
        }
        const tasks = [...this.tasks.values()];
        this.tasks.clear();
        this.materializing = (async () => {
            for (const task of tasks) {
                try {
                    await task.run();
                } catch (error) {
                    console.warn('[FastWarp] deferred costume could not be loaded', error);
                }
            }
            for (const target of this.runtime.targets) {
                if (!target || target.drawableID === null || target.drawableID === undefined) continue;
                const costumes = target.getCostumes ? target.getCostumes() : target.costumes;
                const costume = costumes && costumes[target.currentCostume];
                if (costume && typeof costume.skinId === 'number' && costume.skinId >= 0) {
                    this.renderer.updateDrawableSkinId(target.drawableID, costume.skinId);
                }
            }
            this.deferring = false;
            this.materializing = null;
            this.materialized = true;
            if (this.original.draw) this.original.draw();
        })();
        return this.materializing;
    }

    _wrap () {
        if (this.wrapped) return;
        this.wrapped = true;
        const keep = (name, wrap) => {
            if (typeof this.renderer[name] !== 'function') return;
            const original = this.renderer[name].bind(this.renderer);
            this.original[name] = original;
            this.renderer[name] = wrap(original);
        };
        keep('draw', original => (...args) => {
            if (this.pending) return undefined;
            return original(...args);
        });
        keep('requestSnapshot', original => callback => {
            if (!this.pending) return original(callback);
            this.materialize().then(() => {
                original(callback);
                if (this.original.draw) this.original.draw();
            }, () => original(callback));
        });
        keep('getSkinSize', original => id => {
            if (id < 0 && this.deferring) {
                this.materialize();
                return [0, 0];
            }
            return original(id);
        });
        keep('getSkinRotationCenter', original => id => {
            if (id < 0 && this.deferring) {
                this.materialize();
                return [0, 0];
            }
            return original(id);
        });
        keep('getCurrentSkinSize', original => id => {
            if (this.pending) {
                this.materialize();
                return [0, 0];
            }
            return original(id);
        });
        keep('destroySkin', original => id => {
            if (id < 0 && this.deferring) {
                this.tasks.delete(id);
                return;
            }
            return original(id);
        });
    }
}
