// MPL-2.0. The camera preview layer (scratch-render StageLayering.VIDEO_LAYER) and the
// CPU collision probe used by local video motion (scratch-render Drawable.getFastBounds /
// isTouching plus library.js getLocalMotion).
import {createTexture, uniformLocations} from './gl.js';
import {Affine, Bounds, computeDrawableAffine} from './math.js';
import {tightBounds} from './hull.js';

const VIDEO_WIDTH = 480;
const VIDEO_HEIGHT = 360;
const GHOST = 1 << 6; // ShaderManager effect mask for the ghost effect.

export class VideoLayer {
    constructor (renderer) {
        this.renderer = renderer;
        this.gl = renderer.gl;
        this.width = VIDEO_WIDTH;
        this.height = VIDEO_HEIGHT;
        this.texture = null;
        this.hasFrame = false;
        this.visible = false;
        this.ghost = 1;
        this.program = null;
        this.locations = null;
        this.affine = new Affine();
        computeDrawableAffine(this.affine, 0, 0, 90, 100, 100, VIDEO_WIDTH, VIDEO_HEIGHT,
            VIDEO_WIDTH / 2, VIDEO_HEIGHT / 2, true);
        const a = this.affine, model = this.model = new Float32Array(16);
        model[0] = a.m0; model[1] = a.m1; model[4] = a.m4; model[5] = a.m5;
        model[10] = 1; model[12] = a.m12; model[13] = a.m13; model[15] = 1;
        renderer.video = this;
        // A project loaded while the context is lost gets its layer on the restore.
        if (!renderer._lost) this.restore();
    }

    updateFrame (imageData) {
        const gl = this.gl, renderer = this.renderer;
        if (renderer._lost || !this.texture) return;
        renderer._bindSpare(this.texture);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, imageData);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        this.hasFrame = true;
    }

    clearFrame () {
        this.hasFrame = false;
    }

    setVisible (visible) {
        this.visible = !!visible;
    }

    // The renderer receives the Scratch ghost effect value: 0 visible, 100 invisible.
    setTransparency (transparency) {
        this.ghost = 1 - (Math.max(0, Math.min(transparency, 100)) / 100);
    }

    // Drawn after the backdrop and before the pen and sprites (StageLayering.LAYER_GROUPS).
    draw (fbScaleX, fbScaleY) {
        if (!this.visible || !this.hasFrame || !(this.ghost > 0) || !this.texture) return;
        const renderer = this.renderer, gl = this.gl, l = this.locations;
        renderer._flushInstances();
        renderer._useProgram(this.program);
        gl.uniformMatrix4fv(l.u_projectionMatrix, false, renderer.projection);
        gl.uniformMatrix4fv(l.u_modelMatrix, false, this.model);
        gl.uniform2f(l.u_skinSize, this.width, this.height);
        gl.uniform1f(l.u_ghost, this.ghost);
        gl.uniform1i(l.u_skin, renderer._bindSpare(this.texture, renderer.nearestSampler));
        renderer._bindVertexArray(renderer.spriteVAO);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        renderer.drawStats.drawCalls++;
    }

    // The texture and program went with the context; the layer stays and is made again on restore.
    forgetGL () {
        this.texture = null;
        this.program = null;
        this.locations = null;
        this.hasFrame = false;
    }

    restore () {
        this.texture = createTexture(this.gl, VIDEO_WIDTH, VIDEO_HEIGHT, this.gl.NEAREST);
        this.program = this.renderer._spriteProgram('default', GHOST);
        this.locations = uniformLocations(this.gl, this.program,
            ['u_projectionMatrix', 'u_modelMatrix', 'u_skin', 'u_skinSize', 'u_ghost']);
        this.hasFrame = false;
    }

    dispose () {
        if (this.texture && !this.renderer._lost) this.gl.deleteTexture(this.texture);
        this.texture = null;
        if (this.renderer.video === this) this.renderer.video = null;
        this.visible = false;
        this.hasFrame = false;
    }
}

// A Drawable-shaped object over the renderer's cached CPU query state. Local motion asks it
// for the fast bounds and per-pixel touching exactly like scratch-vm's getLocalMotion.
export const motionDrawable = (renderer, memory, targetPtr) => {
    if (!renderer || !renderer._prepareQueryTarget) return null;
    const state = renderer._prepareQueryTarget(renderer._memoryViews(memory), targetPtr);
    if (!state.costume) return null;
    renderer._readyOutline(state);
    const bounds = tightBounds(state, state.silhouette, new Bounds());
    return {
        updateCPURenderAttributes () {},
        getFastBounds () { return bounds; },
        isTouching (position) { return renderer._touchingCostume(state, position[0], position[1]); }
    };
};
