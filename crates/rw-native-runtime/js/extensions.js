// Keep scratch-vm's built-in block metadata, interpreter dispatch and compiler
// registration. Override the methods that need a native implementation.
// Licensed under GPL-3.0-only (FastWarp).
(function (g) {
    'use strict';

    const toNumber = value => {
        const number = Number(value);
        return Number.isNaN(number) ? 0 : number;
    };

    const mediaResponse = id => new Promise(resolve => {
        if (id == null) return resolve(null);
        const timer = setInterval(() => {
            const value = g.__rw_ext_network_poll(id);
            if (value === undefined) return;
            clearInterval(timer);
            resolve(value);
        }, 16);
    });

    g.__rw_install_extensions = function (vm) {
        const {runtime, extensionManager: manager} = vm;
        const adaptBuiltin = (id, adapt) => {
            const load = manager.builtinExtensions[id];
            manager.builtinExtensions[id] = () => adapt(load());
        };

        runtime.on('PROJECT_STOP_ALL', () => g.__rw_ext_stop_all());
        runtime.on('RUNTIME_DISPOSED', () => {
            g.__rw_ext_network_reset();
            g.__rw_ext_video_state('off');
        });
        const pollVideo = () => g.__rw_ext_video_poll(performance.now(),
            runtime.privacyRestrictionsActive, runtime.ioDevices.video._forceTransparentPreview);
        runtime.on('BEFORE_EXECUTE', pollVideo);
        runtime.on('targetWasCreated', (target, source) => {
            if (source) g.__rw_ext_clone_target(source.id, target.id);
        });
        runtime.on('targetWasRemoved', target => g.__rw_ext_pen('remove', target.id));
        runtime.on('RUNTIME_OPTIONS_CHANGED', options => {
            g.__rw_ext_pen('limits', '', Number(options.miscLimits !== false));
        });

        adaptBuiltin('pen', Upstream => class NativePen extends Upstream {
            // The compiler passes the result of _getPenState to _setOrChangeColorParam.
            // It only needs the target handle because the state lives in Rust.
            _getPenState(target) { return target; }
            _setOrChangeColorParam(param, value, target, change) {
                g.__rw_ext_pen('param', target.id, String(param), toNumber(value), 0, 0, change);
            }
            _onTargetCreated(target, source) {
                if (source && g.__rw_ext_pen('isDown', target.id)) {
                    target.onTargetMoved = this._onTargetMoved;
                }
            }
            _onTargetMoved(target, oldX, oldY, force) {
                this.runtime.renderer.flushBatch();
                g.__rw_ext_pen('move', target.id, oldX, oldY, target.x, target.y, Boolean(force));
                if (!force) this.runtime.requestRedraw();
            }
            clear() {
                this.runtime.renderer.flushBatch();
                g.__rw_ext_pen('clear');
                this.runtime.requestRedraw();
            }
            _stamp(target) {
                this.runtime.renderer.flushBatch();
                g.__rw_ext_pen('stamp', target.id, target.drawableID);
                this.runtime.requestRedraw();
            }
            _penDown(target) {
                this.runtime.renderer.flushBatch();
                g.__rw_ext_pen('down', target.id, target.x, target.y);
                target.onTargetMoved = this._onTargetMoved;
                this.runtime.requestRedraw();
            }
            _penUp(target) {
                g.__rw_ext_pen('up', target.id);
                target.onTargetMoved = null;
            }
            _setPenColorToColor(color, target) {
                const value = typeof color === 'string' && color.startsWith('#') ? color : toNumber(color);
                g.__rw_ext_pen('color', target.id, value);
            }
            _setPenSizeTo(size, target) { g.__rw_ext_pen('setSize', target.id, toNumber(size)); }
            _changePenSizeBy(size, target) { g.__rw_ext_pen('changeSize', target.id, toNumber(size)); }
            _setPenHueToNumber(hue, target) { g.__rw_ext_pen('setHue', target.id, toNumber(hue)); }
            _changePenHueBy(hue, target) { g.__rw_ext_pen('changeHue', target.id, toNumber(hue)); }
            _setPenShadeToNumber(shade, target) { g.__rw_ext_pen('setShade', target.id, toNumber(shade)); }
            _changePenShadeBy(shade, target) { g.__rw_ext_pen('changeShade', target.id, toNumber(shade)); }
        });

        adaptBuiltin('music', Upstream => class NativeMusic extends Upstream {
            _loadAllSounds() {}
            _onTargetCreated() {}
            _setInstrument(instrument, {target}, midi) {
                g.__rw_ext_music_instrument(target.id, toNumber(instrument), midi);
            }
            _updateTempo(tempo) {
                const stage = this.runtime.getTargetForStage();
                if (stage) stage.tempo = g.__rw_ext_music_tempo(tempo);
            }
            getTempo() { return g.__rw_ext_music_tempo(); }
            _trackVoice(voice) {
                if (voice == null) return;
                this._concurrencyCounter++;
                this.runtime.audioEngine.waitForVoice(voice).then(() => { this._concurrencyCounter--; });
            }
            _playNote({target}, note, duration) {
                if (!target || this._isConcurrencyLimited()) return;
                this._trackVoice(g.__rw_ext_music_note(target.id, note, duration, target.volume));
            }
            _playDrumNum({target}, drum) {
                if (this._isConcurrencyLimited()) return;
                this._trackVoice(g.__rw_ext_music_drum(drum + 1, target.volume));
            }
        });

        adaptBuiltin('videoSensing', Upstream => class NativeVideoSensing extends Upstream {
            _loop() {}
            reset() { g.__rw_ext_video_reset(); }
            videoToggle({VIDEO_STATE}) {
                this.globalVideoState = g.__rw_ext_video_state(String(VIDEO_STATE));
            }
            setVideoTransparency({TRANSPARENCY}) {
                this.globalVideoTransparency = g.__rw_ext_video_transparency(toNumber(TRANSPARENCY));
            }
            videoOn({ATTRIBUTE, SUBJECT}, {target}) {
                const restricted = Boolean(this.runtime.privacyRestrictionsActive);
                pollVideo();
                if (SUBJECT === 'this sprite') {
                    this.runtime.renderer.flushBatch();
                    return g.__rw_ext_video_analyze(String(ATTRIBUTE), restricted, target.id, target.drawableID);
                }
                return g.__rw_ext_video_analyze(String(ATTRIBUTE), restricted);
            }
            whenMotionGreaterThan({REFERENCE}, util) {
                const motion = this.videoOn({ATTRIBUTE: 'motion', SUBJECT: 'this sprite'}, util);
                return motion >= 0 && motion > Number(REFERENCE);
            }
        });

        adaptBuiltin('text2speech', Upstream => class NativeText2Speech extends Upstream {
            _onTargetCreated() {}
            _stopAllSpeech() {}
            setVoice({VOICE}, {target}) {
                const index = parseInt(VOICE, 10);
                const voices = Object.keys(this.VOICE_INFO);
                const voice = Number.isNaN(index)
                    ? String(VOICE)
                    : voices[((index - 1) % voices.length + voices.length) % voices.length];
                g.__rw_ext_tts_voice(target.id, voice);
            }
            setCurrentLanguage(locale) {
                const stage = this.runtime.getTargetForStage();
                if (!stage) return;
                if (stage.textToSpeechLanguage) g.__rw_ext_tts_language(stage.textToSpeechLanguage);
                stage.textToSpeechLanguage = g.__rw_ext_tts_language(String(locale));
            }
            speakAndWait({WORDS}, {target}) {
                g.__rw_ext_tts_language(this.getCurrentLanguage());
                if (g.__rw_ext_network_enabled()) {
                    const id = g.__rw_ext_network_speak(target.id, String(WORDS));
                    return mediaResponse(id).then(voice => this.runtime.audioEngine.waitForVoice(voice));
                }
                const voice = g.__rw_ext_tts_speak(target.id, String(WORDS));
                return this.runtime.audioEngine.waitForVoice(voice);
            }
        });

        adaptBuiltin('translate', Upstream => class NativeTranslate extends Upstream {
            getTranslate({WORDS, LANGUAGE}) {
                if (g.__rw_ext_network_enabled()) {
                    // scratch3_translate/index.js:249-283 caches only the last successful pair.
                    if (/^\d+$/.test(WORDS)) return Promise.resolve(WORDS);
                    if (this._lastTextTranslated === WORDS && this._lastLangTranslated === LANGUAGE) {
                        return this._translateResult;
                    }
                    const id = g.__rw_ext_network_translate(String(WORDS), this.getLanguageCodeFromArg(LANGUAGE));
                    return mediaResponse(id).then(result => {
                        if (result === null) return WORDS;
                        this._lastTextTranslated = WORDS;
                        this._lastLangTranslated = LANGUAGE;
                        this._translateResult = result;
                        return result;
                    });
                }
                return g.__rw_ext_translate(String(WORDS), String(LANGUAGE));
            }
            getViewerLanguage() {
                return g.__rw_ext_translate_viewer_language(this.getViewerLanguageCode());
            }
        });

        adaptBuiltin('makeymakey', Upstream => class NativeMakeyMakey extends Upstream {
            constructor(runtime) {
                // Only the metadata methods use the upstream prototype. Rust owns
                // key history and its toggle advances on VM ticks.
                const extension = Object.create(new.target.prototype);
                extension.runtime = runtime;
                runtime.on('KEY_PRESSED', key => g.__rw_ext_makey_key_down(key, performance.now()));
                runtime.on('BEFORE_EXECUTE', () => g.__rw_ext_makey_tick());
                return extension;
            }
            whenMakeyKeyPressed({KEY}, util) {
                return g.__rw_ext_makey_key_pressed(String(KEY),
                    key => util.ioQuery('keyboard', 'getKeyIsDown', [key]));
            }
            whenCodePressed({SEQUENCE}) {
                return g.__rw_ext_makey_sequence(String(SEQUENCE), performance.now());
            }
        });

        runtime.on('PROJECT_LOADED', () => {
            const stage = runtime.getTargetForStage();
            if (!stage) return;
            stage.tempo = g.__rw_ext_music_tempo(stage.tempo ?? 60);
            g.__rw_ext_tts_language(stage.textToSpeechLanguage || vm.getLocale() || 'en');
        });
    };
})(globalThis);
