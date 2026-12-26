//# allFunctionsCalledOnLoad
// MPL-2.0. Camera frames for the video sensing extension, following TurboWarp's
// scratch-gui src/lib/video/video-provider.js and camera.js. The stream never leaves
// the device: frames are drawn to a 2D canvas and read back locally.

export class CameraProvider {
    constructor (runtime) {
        this.runtime = runtime;
        this.enabled = false;
        this.mirror = true;
        this._frameCacheTimeout = 16;
        this._video = null;
        this._track = null;
        this._stream = null;
        this._pending = null;
        this._generation = 0;
        this._workspace = [];
    }

    get videoReady () {
        if (!this.enabled) return false;
        if (!this._video) return false;
        if (!this._track) return false;
        const {videoWidth, videoHeight} = this._video;
        if (typeof videoWidth !== 'number' || typeof videoHeight !== 'number') return false;
        if (videoWidth === 0 || videoHeight === 0) return false;
        return true;
    }

    enableVideo () {
        this.enabled = true;
        if (this._video && this._video.srcObject) return Promise.resolve(this);
        if (this._pending) return this._pending;
        const navigatorObject = typeof navigator === 'object' ? navigator : null;
        const media = navigatorObject && navigatorObject.mediaDevices;
        if (!media || typeof media.getUserMedia !== 'function') {
            this.enabled = false;
            return Promise.resolve(this);
        }
        const generation = this._generation;
        const pending = media.getUserMedia({
            audio: false,
            video: {width: {min: 480, ideal: 640}, height: {min: 360, ideal: 480}}
        }).then(stream => {
            if (!this.enabled || generation !== this._generation) {
                for (const track of stream.getTracks()) track.stop();
                return this;
            }
            const video = document.createElement('video');
            video.muted = true;
            video.playsInline = true;
            video.srcObject = stream;
            this._stream = stream;
            this._track = stream.getTracks()[0] || null;
            this._video = video;
            const played = video.play();
            if (played && typeof played.catch === 'function') played.catch(() => {});
            return this;
        }).catch(() => {
            // No camera or permission denied: getFrame keeps returning null, as in scratch-gui.
            return this;
        });
        this._pending = pending;
        const clear = () => { if (this._pending === pending) this._pending = null; };
        pending.then(clear, clear);
        return pending;
    }

    disableVideo () {
        this.enabled = false;
        this._generation++;
        this._pending = null;
        this._stop();
    }

    _stop () {
        if (this._stream) {
            for (const track of this._stream.getTracks()) track.stop();
        } else if (this._track && typeof this._track.stop === 'function') {
            this._track.stop();
        }
        this._stream = null;
        this._track = null;
        if (this._video) {
            try { this._video.pause(); } catch (_) { /* not playing */ }
            this._video.srcObject = null;
            this._video = null;
        }
        for (const workspace of this._workspace) {
            workspace.lastUpdate = 0;
            workspace.cacheData = {};
        }
    }

    getFrame ({dimensions = [480, 360], mirror = this.mirror, format = 'image-data', cacheTimeout = this._frameCacheTimeout} = {}) {
        if (!this.videoReady) return null;
        const [width, height] = dimensions;
        const workspace = this._getWorkspace({dimensions, mirror: Boolean(mirror)});
        const {context, cacheData} = workspace;
        const video = this._video;
        const now = this.runtime.dateNow();

        if (workspace.lastUpdate + cacheTimeout < now) {
            try {
                context.setTransform(1, 0, 0, 1, 0, 0);
                context.clearRect(0, 0, width, height);
                if (mirror) {
                    context.setTransform(-1, 0, 0, 1, width, 0);
                }
                context.drawImage(video, 0, 0, video.videoWidth, video.videoHeight, 0, 0, width, height);
                context.setTransform(1, 0, 0, 1, 0, 0);
            } catch (_) {
                return null;
            }
            workspace.lastUpdate = now;
        }

        let formatCache = cacheData[format];
        if (!formatCache) {
            formatCache = cacheData[format] = {lastUpdate: 0, lastData: null};
        }
        if (formatCache.lastUpdate + cacheTimeout < now) {
            if (format === 'image-data') {
                try {
                    formatCache.lastData = context.getImageData(0, 0, width, height);
                } catch (_) {
                    return null;
                }
            } else if (format === 'canvas') {
                formatCache.lastUpdate = Infinity;
                formatCache.lastData = workspace.canvas;
            } else {
                formatCache.lastUpdate = Infinity;
                formatCache.lastData = null;
            }
            formatCache.lastUpdate = Math.max(workspace.lastUpdate, formatCache.lastUpdate);
        }
        return formatCache.lastData;
    }

    _getWorkspace ({dimensions, mirror}) {
        let workspace = this._workspace.find(space => (
            space.dimensions.join('-') === dimensions.join('-') && space.mirror === mirror
        ));
        if (!workspace) {
            workspace = {
                dimensions,
                mirror,
                canvas: document.createElement('canvas'),
                lastUpdate: 0,
                cacheData: {}
            };
            workspace.canvas.width = dimensions[0];
            workspace.canvas.height = dimensions[1];
            workspace.context = workspace.canvas.getContext('2d');
            this._workspace.push(workspace);
        }
        return workspace;
    }
}
