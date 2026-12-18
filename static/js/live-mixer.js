(function (global) {
    'use strict';

    function escapeHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    function formatTime(sec) {
        if (!isFinite(sec) || sec < 0) sec = 0;
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    const DECK_KEYS = ['a', 'b'];
    const TARGET_LUFS = -14.0;

    /**
     * VirtualDJ-style two-deck live console built on sample-accurate Web Audio
     * buffers (AudioBufferSourceNode) instead of <audio currentTime>.
     *
     * Per-deck chain:
     *   source -> EQ low -> EQ mid -> EQ high -> filter -> wah -> delay
     *          -> channel gain (slider * auto-gain) -> analyser
     *          -> crossfader gain -> master -> limiter -> destination
     *
     * Playback position is tracked analytically against the AudioContext clock
     * (anchor.position + (ctx.currentTime - anchor.time) * rate), so it has
     * sub-millisecond precision and scheduling loops/restarts is sample-exact.
     * Sync matches tempo and phase and then holds phase with a PLL that trims
     * playbackRate slightly instead of seeking.
     */
    class LiveMixer {
        constructor(trackManager) {
            this.tm = trackManager;
            this.ctx = null;
            this.master = null;
            this.limiter = null;
            this.masterAnalyser = null;
            this.masterData = null;

            this.decks = DECK_KEYS.map(() => this._makeDeck());
            this._bufferCache = new Map();
            this._bufferPromises = new Map();

            const el = id => document.getElementById(id);
            this.selects = DECK_KEYS.map(k => el(`live-${k}-select`));
            this.toggles = DECK_KEYS.map(k => el(`live-${k}-toggle`));
            this.cues = DECK_KEYS.map(k => el(`live-${k}-cue`));
            this.syncBtns = DECK_KEYS.map(k => el(`live-${k}-sync`));
            this.jumpBack = DECK_KEYS.map(k => el(`live-${k}-jump-back`));
            this.jumpFwd = DECK_KEYS.map(k => el(`live-${k}-jump-fwd`));
            this.jogs = DECK_KEYS.map(k => el(`live-${k}-jog`));
            this.times = DECK_KEYS.map(k => el(`live-${k}-time`));
            this.titles = DECK_KEYS.map(k => el(`live-${k}-title`));
            this.bpms = DECK_KEYS.map(k => el(`live-${k}-bpm`));
            this.keys = DECK_KEYS.map(k => el(`live-${k}-key`));
            this.metas = DECK_KEYS.map(k => el(`live-${k}-meta`));
            this.rems = DECK_KEYS.map(k => el(`live-${k}-rem`));
            this.eqSliders = DECK_KEYS.map(k => ({
                low: el(`live-${k}-low`),
                mid: el(`live-${k}-mid`),
                high: el(`live-${k}-high`)
            }));
            this.gainSliders = DECK_KEYS.map(k => el(`live-${k}-gain`));
            this.filterSliders = DECK_KEYS.map(k => el(`live-${k}-filter`));
            this.vus = DECK_KEYS.map(k => el(`live-${k}-vu`));
            this.waveWraps = DECK_KEYS.map(k => el(`live-wave-${k}`));
            this.waveCanvasesTop = DECK_KEYS.map(k => el(`live-wave-canvas-${k}`));
            this.waveCanvasesDeck = DECK_KEYS.map(k => el(`live-${k}-wave`));
            this.pitchSliders = DECK_KEYS.map(k => el(`live-${k}-pitch`));
            this.pitchLabels = DECK_KEYS.map(k => el(`live-${k}-pitch-val`));
            this.fxSelects = DECK_KEYS.map(k => el(`live-${k}-fx`));
            this.fxDepths = DECK_KEYS.map(k => el(`live-${k}-fx-depth`));
            this.loopBtns = DECK_KEYS.map(k => Array.from(document.querySelectorAll(`.loop-btn[data-deck="${k}"]`)));
            this.loopIn = DECK_KEYS.map(k => el(`live-${k}-loop-in`));
            this.loopOut = DECK_KEYS.map(k => el(`live-${k}-loop-out`));
            this.loopOff = DECK_KEYS.map(k => el(`live-${k}-loop-off`));
            this.gridBack = DECK_KEYS.map(k => el(`live-${k}-grid-back`));
            this.gridFwd = DECK_KEYS.map(k => el(`live-${k}-grid-fwd`));
            this.gridSet = DECK_KEYS.map(k => el(`live-${k}-grid-set`));
            this.gridBpm = DECK_KEYS.map(k => el(`live-${k}-grid-bpm`));
            this.gridApply = DECK_KEYS.map(k => el(`live-${k}-grid-apply`));
            this.gridReset = DECK_KEYS.map(k => el(`live-${k}-grid-reset`));
            this.masterVu = el('live-master-vu');
            this.quantCheckbox = el('live-quant');
            this.quantRes = el('live-quant-res');
            this.phraseCheckbox = el('live-phrase-sync');
            this.bassSwapCheckbox = el('live-bass-swap');

            this.crossfader = el('live-crossfader');
            this.stopBtn = el('live-stop');
            this.hint = el('live-hint');

            this._lastSyncCheck = 0;
            this._lastWaveDraw = 0;

            this._bind();
            this.refreshSelectors();
            this.tm.onChange(() => this.refreshSelectors());

            this._tick();
        }

        _makeDeck() {
            const dur = 0;
            return {
                buffer: null, source: null, sources: [],
                eqLow: null, eqMid: null, eqHigh: null,
                filter: null, wah: null, delay: null, fxLfo: null, fxDepth: null,
                gain: null, xfade: null, analyser: null, data: null,
                track: null, loading: false,
                rate: 1, pitch: 0, pll: 1, autoGain: 1,
                playing: false,
                anchor: { pos: 0, time: 0, rate: 1 },
                prevAnchor: null,
                loopScheduledFor: null,
                cuePoint: null,
                syncedTo: null,
                dragging: false,
                marker: null,
                duration: dur
            };
        }

        _ensureCtx() {
            if (this.ctx) return;
            const Ctx = window.AudioContext || window.webkitAudioContext;
            try {
                this.ctx = new Ctx({ sampleRate: 44100, latencyHint: 'interactive' });
            } catch (err) {
                this.ctx = new Ctx();
            }

            this.master = this.ctx.createGain();
            this.limiter = this.ctx.createDynamicsCompressor();
            this.limiter.threshold.value = -3;
            this.limiter.knee.value = 0;
            this.limiter.ratio.value = 20;
            this.limiter.attack.value = 0.003;
            this.limiter.release.value = 0.1;

            this.masterAnalyser = this.ctx.createAnalyser();
            this.masterAnalyser.fftSize = 256;
            this.masterData = new Uint8Array(this.masterAnalyser.fftSize);

            this.master.connect(this.limiter);
            this.limiter.connect(this.masterAnalyser);
            this.masterAnalyser.connect(this.ctx.destination);

            this.decks.forEach(deck => {
                deck.eqLow = this.ctx.createBiquadFilter();
                deck.eqLow.type = 'lowshelf';
                deck.eqLow.frequency.value = 200;
                deck.eqLow.gain.value = 0;

                deck.eqMid = this.ctx.createBiquadFilter();
                deck.eqMid.type = 'peaking';
                deck.eqMid.frequency.value = 1000;
                deck.eqMid.Q.value = 1;
                deck.eqMid.gain.value = 0;

                deck.eqHigh = this.ctx.createBiquadFilter();
                deck.eqHigh.type = 'highshelf';
                deck.eqHigh.frequency.value = 4000;
                deck.eqHigh.gain.value = 0;

                deck.filter = this.ctx.createBiquadFilter();
                deck.filter.type = 'lowpass';
                deck.filter.frequency.value = 20000;
                deck.filter.Q.value = 0.7;

                deck.wah = this.ctx.createBiquadFilter();
                deck.wah.type = 'allpass';
                deck.wah.frequency.value = 1000;
                deck.wah.Q.value = 3;

                deck.delay = this.ctx.createDelay(0.05);
                deck.delay.delayTime.value = 0;

                deck.fxLfo = this.ctx.createOscillator();
                deck.fxLfo.frequency.value = 2;
                deck.fxLfo.start();
                deck.fxDepth = this.ctx.createGain();
                deck.fxDepth.gain.value = 0;
                deck.fxLfo.connect(deck.fxDepth);

                deck.gain = this.ctx.createGain();
                deck.gain.gain.value = 0;

                deck.xfade = this.ctx.createGain();
                deck.xfade.gain.value = 0.5;

                deck.analyser = this.ctx.createAnalyser();
                deck.analyser.fftSize = 256;
                deck.data = new Uint8Array(deck.analyser.fftSize);

                deck.eqLow.connect(deck.eqMid);
                deck.eqMid.connect(deck.eqHigh);
                deck.eqHigh.connect(deck.filter);
                deck.filter.connect(deck.wah);
                deck.wah.connect(deck.delay);
                deck.delay.connect(deck.gain);
                deck.gain.connect(deck.analyser);
                deck.gain.connect(deck.xfade);
                deck.xfade.connect(this.master);
            });

            this._applyMix();
            for (let i = 0; i < 2; i++) {
                ['low', 'mid', 'high'].forEach(band => {
                    if (this.eqSliders[i][band]) {
                        this._applyEq(i, band, this.eqSliders[i][band].value);
                    }
                });
                if (this.filterSliders[i]) {
                    this._applyFilter(i, this.filterSliders[i].value);
                }
                this._applyFx(i);
            }
            // Any decks that were started before ctx existed are re-anchored
            this.decks.forEach(deck => {
                deck.anchor = { pos: deck.anchor.pos || 0, time: 0, rate: this._effectiveRate(deck) };
                deck.anchor.time = this.ctx.currentTime;
            });
        }

        _bind() {
            this.selects.forEach((sel, i) => {
                sel.addEventListener('change', () => this._loadTrack(i, sel.value, true));
            });

            this.toggles.forEach((btn, i) => {
                btn.addEventListener('click', () => this.toggle(i).catch(err => this._setHint(err.message)));
            });

            this.cues.forEach((btn, i) => {
                btn.addEventListener('click', () => this.cue(i));
            });

            this.syncBtns.forEach((btn, i) => {
                btn.addEventListener('click', () => this.syncDeck(i));
            });

            this.jumpBack.forEach((btn, i) => {
                btn.addEventListener('click', () => this.jump(i, -4));
            });
            this.jumpFwd.forEach((btn, i) => {
                btn.addEventListener('click', () => this.jump(i, 4));
            });

            this.gainSliders.forEach(slider => {
                slider.addEventListener('input', () => this._applyMix());
            });

            this.eqSliders.forEach((set, i) => {
                ['low', 'mid', 'high'].forEach(band => {
                    if (set[band]) {
                        set[band].addEventListener('input', () => this._applyEq(i, band, set[band].value));
                    }
                });
            });

            this.filterSliders.forEach((slider, i) => {
                slider.addEventListener('input', () => this._applyFilter(i, slider.value));
            });

            this.pitchSliders.forEach((slider, i) => {
                if (!slider) return;
                slider.addEventListener('input', () => this._onPitch(i, slider.value));
            });
            this.fxSelects.forEach((sel, i) => {
                if (sel) sel.addEventListener('change', () => this._applyFx(i));
            });
            this.fxDepths.forEach((slider, i) => {
                if (slider) slider.addEventListener('input', () => this._applyFx(i));
            });
            this.loopBtns.forEach((btns, i) => {
                btns.forEach(btn => btn.addEventListener('click', () => this.setBeatLoop(i, parseInt(btn.dataset.beats, 10))));
            });
            this.loopIn.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this.setLoopIn(i));
            });
            this.loopOut.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this.setLoopOut(i));
            });
            this.loopOff.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this.clearLoop(i));
            });
            this.gridBack.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this._nudgeGrid(i, -1));
            });
            this.gridFwd.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this._nudgeGrid(i, 1));
            });
            this.gridSet.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this._applyGridEdit(i, {
                    action: 'set_anchor', value: this._position(this.decks[i])
                }));
            });
            this.gridApply.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this._setGridBpm(i));
            });
            this.gridReset.forEach((btn, i) => {
                if (btn) btn.addEventListener('click', () => this._applyGridEdit(i, { action: 'reset' }));
            });
            this.waveWraps.forEach((el, i) => this._bindWave(i, el));
            this.waveCanvasesDeck.forEach((el, i) => this._bindWave(i, el));

            if (this.crossfader) {
                this.crossfader.addEventListener('input', () => this._applyMix());
            }
            if (this.bassSwapCheckbox) {
                this.bassSwapCheckbox.addEventListener('change', () => {
                    for (let i = 0; i < 2; i++) {
                        ['low', 'mid', 'high'].forEach(band => {
                            if (this.eqSliders[i][band]) {
                                this._applyEq(i, band, this.eqSliders[i][band].value);
                            }
                        });
                    }
                });
            }
            if (this.stopBtn) {
                this.stopBtn.addEventListener('click', () => this.stopAll());
            }

            this.jogs.forEach((jog, i) => this._bindJog(i, jog));

            // Double-click any slider to snap it back to its default value
            const sliders = [];
            this.eqSliders.forEach(set => {
                ['low', 'mid', 'high'].forEach(band => { if (set[band]) sliders.push(set[band]); });
            });
            this.gainSliders.concat(this.filterSliders, this.pitchSliders,
                this.fxDepths, [this.crossfader]).forEach(sl => { if (sl) sliders.push(sl); });

            sliders.forEach(slider => {
                slider.title = (slider.title ? slider.title + ' · ' : '') + 'Двойной клик — сброс';
                slider.addEventListener('dblclick', () => {
                    slider.value = slider.defaultValue;
                    slider.dispatchEvent(new Event('input', { bubbles: true }));
                    slider.dispatchEvent(new Event('change', { bubbles: true }));
                });
            });
        }

        _bindJog(i, el) {
            if (!el) return;

            const marker = document.createElement('div');
            marker.className = 'jog-marker';
            el.appendChild(marker);
            this.decks[i].marker = marker;

            const deck = this.decks[i];
            let startX = 0;
            let startPos = 0;

            el.addEventListener('pointerdown', e => {
                if (!deck.buffer) return;
                deck.dragging = true;
                deck.syncedTo = null;
                deck._resumeAfterDrag = deck.playing;
                startX = e.clientX;
                startPos = this._position(deck);
                if (deck.playing) this._pauseDeck(deck);
                try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
            });

            el.addEventListener('pointermove', e => {
                if (!deck.dragging) return;
                const dx = e.clientX - startX;
                let pos = startPos + dx * 0.05;
                pos = Math.max(0, Math.min(pos, this._duration(deck)));
                this._seek(deck, pos, false);
            });

            const end = () => {
                if (deck.dragging && deck.buffer) {
                    this._seek(deck, this._position(deck), true);
                    if (deck._resumeAfterDrag) {
                        this._startSource(deck, this._position(deck), this.ctx.currentTime + 0.004);
                        this._setPlayState(i, true);
                    }
                }
                deck.dragging = false;
                deck._resumeAfterDrag = false;
            };
            el.addEventListener('pointerup', end);
            el.addEventListener('pointercancel', end);
            el.addEventListener('pointerleave', end);
        }

        _setPlayState(i, playing) {
            if (this.toggles[i]) {
                this.toggles[i].textContent = playing ? '⏸' : '▶';
                this.toggles[i].classList.toggle('active', playing);
            }
        }

        _setHint(text) {
            if (this.hint) this.hint.textContent = text;
        }

        refreshSelectors() {
            const tracks = this.tm.getOrderedTracks();
            const options = tracks
                .map((t, idx) => `<option value="${t.id}">${idx + 1}. ${escapeHtml(t.original_filename || t.filename)}</option>`)
                .join('');

            this.selects.forEach(sel => {
                const prev = sel.value;
                sel.innerHTML = options;
                if (prev && tracks.some(t => t.id === prev)) sel.value = prev;
            });
            if (tracks.length >= 2 && !this.selects[1].value) {
                this.selects[1].value = tracks[1].id;
            }
        }

        _trackById(id) {
            return this.tm.getOrderedTracks().find(t => t.id === id) || null;
        }

        _duration(deck) {
            if (deck.buffer) return deck.buffer.duration;
            return (deck.track && deck.track.duration) || 0;
        }

        _effectiveRate(deck) {
            return (deck.rate || 1) * (1 + (deck.pitch || 0) / 100) * (deck.pll || 1);
        }

        _position(deck) {
            if (!deck.playing || !this.ctx) return deck.anchor.pos || 0;
            const now = this.ctx.currentTime;
            const a = deck.anchor;
            if (now < a.time && deck.prevAnchor) {
                const p = deck.prevAnchor;
                return p.pos + (now - p.time) * p.rate;
            }
            return a.pos + (now - a.time) * a.rate;
        }

        _getBuffer(track) {
            if (this._bufferCache.has(track.id)) {
                return Promise.resolve(this._bufferCache.get(track.id));
            }
            if (this._bufferPromises.has(track.id)) {
                return this._bufferPromises.get(track.id);
            }
            const url = track.url || `/api/tracks/${encodeURIComponent(track.id)}/audio`;
            const promise = fetch(url)
                .then(r => {
                    if (!r.ok) throw new Error(`Не удалось загрузить аудио (${r.status})`);
                    return r.arrayBuffer();
                })
                .then(ab => new Promise((resolve, reject) => {
                    const onOk = buf => resolve(buf);
                    const onErr = err => reject(err instanceof Error ? err : new Error('Ошибка декодирования аудио'));
                    const res = this.ctx.decodeAudioData(ab, onOk, onErr);
                    if (res && typeof res.then === 'function') res.then(onOk, onErr);
                }))
                .then(buf => {
                    this._bufferCache.set(track.id, buf);
                    this._bufferPromises.delete(track.id);
                    return buf;
                })
                .catch(err => {
                    this._bufferPromises.delete(track.id);
                    throw err;
                });
            this._bufferPromises.set(track.id, promise);
            return promise;
        }

        _autoGainFor(track) {
            const lufs = track && typeof track.lufs === 'number' ? track.lufs : 0;
            if (!lufs || !isFinite(lufs)) return 1.0;
            const g = Math.pow(10, (TARGET_LUFS - lufs) / 20);
            return Math.max(0.25, Math.min(2.5, g));
        }

        _loadTrack(i, trackId, autoplay) {
            const deck = this.decks[i];
            const track = this._trackById(trackId);
            if (!track) return;

            this._ensureCtx();
            deck.track = track;
            deck.cuePoint = null;
            deck.syncedTo = null;
            deck.loop = null;
            deck.loopIn = null;
            deck.loopScheduledFor = null;
            deck.prevAnchor = null;
            deck.rate = 1;
            deck.pitch = 0;
            deck.pll = 1;
            deck.autoGain = this._autoGainFor(track);
            deck.buffer = null;
            deck.duration = track.duration || 0;

            this._stopAllSources(deck);
            deck.playing = false;
            deck.anchor = { pos: 0, time: this.ctx.currentTime, rate: 1 };
            if (this.pitchSliders[i]) this.pitchSliders[i].value = 0;
            if (this.pitchLabels[i]) this.pitchLabels[i].textContent = '+0.0%';
            if (this.gridBpm[i]) this.gridBpm[i].value = track.bpm || '';
            if (this.syncBtns[i]) this.syncBtns[i].classList.remove('active');
            this._updateLoopUI(i);
            this._applyMix();

            this.decks.forEach(other => { if (other !== deck) other.syncedTo = null; });

            deck.loading = true;
            this._setHint(`Декодирование: ${track.original_filename || track.filename}...`);
            this._getBuffer(track)
                .then(buffer => {
                    if (deck.track !== track) return; // stale load
                    deck.buffer = buffer;
                    deck.duration = buffer.duration;
                    deck.loading = false;
                    deck.anchor = { pos: 0, time: this.ctx.currentTime, rate: this._effectiveRate(deck) };
                    this._setHint(`Готово: ${track.original_filename || track.filename}`);
                    this._updateMeta();
                    if (autoplay) this.toggle(i).catch(err => this._setHint(err.message));
                })
                .catch(err => {
                    deck.loading = false;
                    this._setHint('Ошибка загрузки: ' + err.message);
                });

            this._updateMeta();
        }

        /** Load a track directly onto a deck (used by track-list buttons). */
        loadToDeck(key, trackId) {
            const i = DECK_KEYS.indexOf(String(key).toLowerCase());
            if (i < 0) return;
            if (this.selects[i]) this.selects[i].value = trackId;
            this._loadTrack(i, trackId, true);
        }

        _startSource(deck, pos, when) {
            if (!this.ctx || !deck.buffer) return;
            const rate = this._effectiveRate(deck);
            const dur = deck.buffer.duration;

            if (deck.loop && deck.loop.end - deck.loop.start > 0.05 && pos >= deck.loop.end) {
                const len = deck.loop.end - deck.loop.start;
                pos = deck.loop.start + ((pos - deck.loop.start) % len);
            }
            const offset = Math.max(0, Math.min(pos, Math.max(0, dur - 0.002)));

            const src = this.ctx.createBufferSource();
            src.buffer = deck.buffer;
            src.playbackRate.value = rate;
            src.connect(deck.eqLow);

            this._stopAllSources(deck);

            deck.source = src;
            deck.sources = [src];
            deck.anchor = { pos: offset, time: when, rate };
            deck.prevAnchor = null;
            deck.loopScheduledFor = null;
            deck.playing = true;
            src.start(when, offset);
            this._scheduleLoop(deck);
        }

        _stopAllSources(deck, when) {
            if (deck.sources && deck.sources.length) {
                deck.sources.forEach(s => {
                    try {
                        if (when !== undefined) s.stop(when);
                        else s.stop();
                    } catch (err) { /* already stopped */ }
                });
            }
            deck.sources = [];
            deck.source = null;
            deck.loopScheduledFor = null;
            deck.prevAnchor = null;
        }

        _scheduleLoop(deck) {
            if (!deck.loop || !deck.playing || !deck.source || !deck.buffer) return;
            if (deck.loopScheduledFor != null) return;
            const loop = deck.loop;
            const cur = deck.anchor;
            const dur = deck.buffer.duration;
            if (loop.end > dur) loop.end = dur;
            if (loop.end - loop.start < 0.05) return;
            if (cur.pos >= loop.end - 0.004) return;

            const rate = cur.rate;
            const tEnd = cur.time + (loop.end - cur.pos) / rate;

            const next = this.ctx.createBufferSource();
            next.buffer = deck.buffer;
            next.playbackRate.value = rate;
            next.connect(deck.eqLow);
            next.start(tEnd, Math.max(0, Math.min(loop.start, dur - 0.002)));
            try { deck.source.stop(tEnd); } catch (err) { /* ignore */ }

            deck.prevAnchor = cur;
            deck.anchor = { pos: loop.start, time: tEnd, rate };
            deck.source = next;
            deck.sources.push(next);
            deck.loopScheduledFor = tEnd;
        }

        _applyEffectiveRate(deck) {
            if (!this.ctx) return;
            const rate = this._effectiveRate(deck);
            const now = this.ctx.currentTime;
            if (deck.playing) {
                const pos = this._position(deck);
                if (deck.loopScheduledFor != null) {
                    this._stopAllSources(deck);
                    this._startSource(deck, pos, now + 0.004);
                } else {
                    deck.anchor = { pos, time: now, rate };
                    deck.prevAnchor = null;
                    if (deck.source) {
                        try { deck.source.playbackRate.setValueAtTime(rate, now); } catch (err) { /* ignore */ }
                    }
                }
            } else {
                deck.anchor = { pos: deck.anchor.pos || 0, time: now, rate };
            }
        }

        _seek(deck, pos, quantize) {
            if (!deck.buffer) return;
            let target = quantize ? this._quantize(deck, pos) : pos;
            const dur = this._duration(deck);
            target = Math.max(0, Math.min(target, Math.max(0, dur - 0.01)));
            const wasPlaying = deck.playing;
            const now = this.ctx ? this.ctx.currentTime : 0;

            this._stopAllSources(deck);
            deck.prevAnchor = null;
            deck.loopScheduledFor = null;
            deck.anchor = { pos: target, time: now, rate: this._effectiveRate(deck) };
            deck.playing = false;

            if (wasPlaying) {
                this._startSource(deck, target, now + 0.004);
            }
            this._updateMeta();
        }

        _pauseDeck(deck) {
            if (!deck.playing) return;
            const pos = this._position(deck);
            this._stopAllSources(deck);
            deck.playing = false;
            deck.anchor = { pos: Math.max(0, pos), time: this.ctx.currentTime, rate: this._effectiveRate(deck) };
            deck.prevAnchor = null;
            deck.loopScheduledFor = null;
            const i = this.decks.indexOf(deck);
            if (i >= 0) this._setPlayState(i, false);
        }

        async toggle(i) {
            const deck = this.decks[i];
            this._ensureCtx();
            if (this.ctx.state === 'suspended') await this.ctx.resume();

            if (!deck.track) {
                const id = this.selects[i].value;
                if (id) this._loadTrack(i, id, false);
                return;
            }
            if (deck.loading) return;
            if (!deck.buffer) {
                this._setHint('Трек ещё не готов');
                return;
            }

            if (deck.playing) {
                this._pauseDeck(deck);
            } else {
                let pos = deck.anchor.pos || 0;
                if (pos >= this._duration(deck) - 0.05) pos = 0;
                this._startSource(deck, pos, this.ctx.currentTime + 0.004);
                this._setPlayState(i, true);
            }
            this._updateMeta();
        }

        stopAll() {
            this.decks.forEach((deck, i) => {
                this._stopAllSources(deck);
                deck.playing = false;
                deck.anchor = { pos: 0, time: this.ctx ? this.ctx.currentTime : 0, rate: this._effectiveRate(deck) };
                deck.prevAnchor = null;
                deck.loopScheduledFor = null;
                deck.syncedTo = null;
                this._setPlayState(i, false);
            });
            this._updateMeta();
        }

        cue(i) {
            const deck = this.decks[i];
            if (!deck.track || !deck.buffer) return;
            deck.syncedTo = null;
            const label = i === 0 ? 'A' : 'B';
            if (deck.cuePoint == null) {
                deck.cuePoint = this._quantize(deck, this._position(deck));
                this._seek(deck, deck.cuePoint, false);
                this._setHint(`Deck ${label}: CUE установлен на ${formatTime(deck.cuePoint)}`);
            } else {
                const wasPlaying = deck.playing;
                this._seek(deck, deck.cuePoint, false);
                if (wasPlaying) this._pauseDeck(deck);
                this._setHint(`Deck ${label}: возврат к CUE ${formatTime(deck.cuePoint)}`);
            }
        }

        _quantize(deck, t) {
            if (!this.quantCheckbox || !this.quantCheckbox.checked) return t;
            const div = Math.max(1, parseInt(this.quantRes && this.quantRes.value, 10) || 1);
            const track = deck.track;
            if (!track) return t;

            const grid = track.beat_grid;
            let snapped = t;

            if (grid && grid.length >= 2) {
                const n = grid.length;
                if (t <= grid[0]) {
                    const p = grid[1] - grid[0];
                    snapped = grid[0] + Math.round((t - grid[0]) / (p / div)) * (p / div);
                } else if (t >= grid[n - 1]) {
                    const p = grid[n - 1] - grid[n - 2];
                    snapped = grid[n - 1] + Math.round((t - grid[n - 1]) / (p / div)) * (p / div);
                } else {
                    let lo = 0, hi = n - 1;
                    while (hi - lo > 1) {
                        const mid = (lo + hi) >> 1;
                        if (grid[mid] <= t) lo = mid; else hi = mid;
                    }
                    const p = grid[hi] - grid[lo];
                    snapped = grid[lo] + Math.round((t - grid[lo]) / (p / div)) * (p / div);
                }
            } else {
                const p = this._beatPeriod(deck);
                if (p) {
                    const anchor = this._beatAnchor(deck, p);
                    snapped = anchor + Math.round((t - anchor) / (p / div)) * (p / div);
                }
            }

            if (snapped < 0) snapped = 0;
            const dur = this._duration(deck);
            if (dur && snapped > dur) snapped = dur;
            return snapped;
        }

        jump(i, beats) {
            const deck = this.decks[i];
            if (!deck.track || !deck.buffer) return;
            const period = this._localPeriod(deck) || 0.5;
            const pos = this._position(deck) + beats * period;
            this._seek(deck, pos, true);
        }

        _applyMix() {
            if (!this.ctx) return;

            let xv = this.crossfader ? parseInt(this.crossfader.value, 10) : 50;
            if (isNaN(xv)) xv = 50;
            const x = Math.max(0, Math.min(100, xv)) / 100;

            const xf = [Math.cos(x * Math.PI / 2), Math.sin(x * Math.PI / 2)];
            const now = this.ctx.currentTime;

            this.decks.forEach((deck, i) => {
                if (deck.xfade) deck.xfade.gain.setTargetAtTime(xf[i], now, 0.01);
                const slider = this.gainSliders[i];
                let vol = slider ? parseInt(slider.value, 10) : 0;
                if (isNaN(vol)) vol = 0;
                const trim = deck.autoGain || 1;
                if (deck.gain) deck.gain.gain.setTargetAtTime((vol / 100) * trim, now, 0.01);

                const lowSlider = this.eqSliders[i] && this.eqSliders[i].low;
                const eqVal = lowSlider ? parseFloat(lowSlider.value) || 0 : 0;
                const trimLow = this._bassSwapTrim(i, x);
                if (deck.eqLow) deck.eqLow.gain.setTargetAtTime(eqVal + trimLow, now, 0.01);
            });
        }

        // Classic "bass swap": the incoming deck stays without lows until the
        // crossfader passes the centre, then lows move over within a narrow
        // 10% band so the two kicks never stack.
        _bassSwapTrim(i, x) {
            const enabled = this.bassSwapCheckbox && this.bassSwapCheckbox.checked;
            if (!enabled) return 0;
            const lo = 0.45;
            const hi = 0.55;
            if (i === 0) {
                if (x <= lo) return 0;
                if (x >= hi) return -24;
                return -24 * (x - lo) / (hi - lo);
            }
            if (x <= lo) return -24;
            if (x >= hi) return 0;
            return -24 * (hi - x) / (hi - lo);
        }

        _applyEq(i, band, value) {
            const deck = this.decks[i];
            if (!this.ctx || !deck) return;
            const node = band === 'low' ? deck.eqLow : band === 'mid' ? deck.eqMid : deck.eqHigh;
            if (!node) return;
            let val = parseFloat(value) || 0;

            if (band === 'low') {
                if (this.crossfader) {
                    let xv = parseInt(this.crossfader.value, 10);
                    if (isNaN(xv)) xv = 50;
                    val += this._bassSwapTrim(i, Math.max(0, Math.min(100, xv)) / 100);
                }
            }
            node.gain.setTargetAtTime(val, this.ctx.currentTime, 0.01);
        }

        _applyFilter(i, value) {
            const deck = this.decks[i];
            if (!this.ctx || !deck || !deck.filter) return;
            const v = (parseFloat(value) || 0) / 100;
            const now = this.ctx.currentTime;

            if (v < -0.02) {
                deck.filter.type = 'lowpass';
                deck.filter.frequency.setTargetAtTime(20000 * Math.pow(0.01, -v), now, 0.02);
            } else if (v > 0.02) {
                deck.filter.type = 'highpass';
                deck.filter.frequency.setTargetAtTime(20 * Math.pow(400, v), now, 0.02);
            } else {
                deck.filter.type = 'lowpass';
                deck.filter.frequency.setTargetAtTime(20000, now, 0.02);
            }
        }

        _applyFx(i) {
            const deck = this.decks[i];
            if (!this.ctx || !deck || !deck.wah) return;
            const sel = this.fxSelects[i];
            const depthSlider = this.fxDepths[i];
            const type = sel ? sel.value : 'none';
            const depth = depthSlider ? (parseFloat(depthSlider.value) || 0) / 100 : 0.5;
            const now = this.ctx.currentTime;

            try { deck.fxDepth.disconnect(); } catch (err) { /* ignore */ }
            deck.fxDepth.gain.setTargetAtTime(0, now, 0.02);
            deck.wah.type = 'allpass';
            deck.delay.delayTime.setTargetAtTime(0, now, 0.02);

            if (type === 'wah') {
                deck.wah.type = 'bandpass';
                deck.wah.frequency.setTargetAtTime(1000, now, 0.02);
                deck.fxLfo.frequency.setTargetAtTime(2.8, now, 0.02);
                deck.fxDepth.gain.setTargetAtTime(1200 * depth, now, 0.02);
                deck.fxDepth.connect(deck.wah.frequency);
            } else if (type === 'flanger') {
                deck.delay.delayTime.setTargetAtTime(0.004, now, 0.02);
                deck.fxLfo.frequency.setTargetAtTime(0.7, now, 0.02);
                deck.fxDepth.gain.setTargetAtTime(0.003 * depth, now, 0.02);
                deck.fxDepth.connect(deck.delay.delayTime);
            }
        }

        _onPitch(i, value) {
            const deck = this.decks[i];
            const v = parseFloat(value) || 0;
            deck.pitch = v;
            if (this.pitchLabels[i]) {
                this.pitchLabels[i].textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
            }
            deck.syncedTo = null;
            this._applyEffectiveRate(deck);
        }

        setBeatLoop(i, beats) {
            const deck = this.decks[i];
            if (!deck.track || !deck.buffer || !beats) return;
            const period = this._localPeriod(deck) || 0.5;
            const dur = this._duration(deck);
            const start = this._quantize(deck, this._position(deck));
            const wasPlaying = deck.playing;

            let end = start + beats * period;
            if (end > dur) end = dur;
            deck.loop = { start, end, beats };
            deck.loopIn = start;
            deck.loopScheduledFor = null;
            this._updateLoopUI(i);

            if (wasPlaying) {
                this._stopAllSources(deck);
                deck.playing = false;
                this._startSource(deck, start, this.ctx.currentTime + 0.004);
            } else {
                this._seek(deck, start, false);
            }
            this._setHint(`Deck ${i === 0 ? 'A' : 'B'}: LOOP ${beats} бит`);
        }

        setLoopIn(i) {
            const deck = this.decks[i];
            if (!deck.track) return;
            deck.loopIn = this._quantize(deck, this._position(deck));
            this._setHint(`Deck ${i === 0 ? 'A' : 'B'}: LOOP IN ${formatTime(deck.loopIn)}`);
        }

        setLoopOut(i) {
            const deck = this.decks[i];
            if (!deck.track) return;
            if (deck.loopIn == null) {
                this._setHint('Сначала нажмите ВХОД');
                return;
            }
            const out = this._quantize(deck, this._position(deck));
            if (out <= deck.loopIn + 0.05) {
                this._setHint('ВЫХОД должен быть позже ВХОД');
                return;
            }
            deck.syncedTo = null;
            if (this.syncBtns[i]) this.syncBtns[i].classList.remove('active');
            deck.loop = { start: deck.loopIn, end: out, beats: null };
            deck.loopScheduledFor = null;
            if (deck.playing) {
                const pos = this._position(deck);
                this._stopAllSources(deck);
                deck.playing = false;
                this._startSource(deck, pos < out ? pos : deck.loopIn, this.ctx.currentTime + 0.004);
            }
            this._updateLoopUI(i);
            this._setHint(`Deck ${i === 0 ? 'A' : 'B'}: LOOP ${formatTime(deck.loop.start)}–${formatTime(deck.loop.end)}`);
        }

        clearLoop(i) {
            const deck = this.decks[i];
            deck.loop = null;
            deck.loopIn = null;
            deck.loopScheduledFor = null;
            if (deck.playing && deck.buffer) {
                const pos = Math.max(0, Math.min(this._position(deck), this._duration(deck) - 0.02));
                this._stopAllSources(deck);
                deck.playing = false;
                this._startSource(deck, pos, this.ctx.currentTime + 0.004);
            }
            this._updateLoopUI(i);
        }

        _updateLoopUI(i) {
            const deck = this.decks[i];
            const activeBeats = deck.loop && deck.loop.beats != null ? deck.loop.beats : null;
            this.loopBtns[i].forEach(btn => {
                btn.classList.toggle('active', activeBeats != null && parseInt(btn.dataset.beats, 10) === activeBeats);
            });
        }

        _effectiveBpm(deck) {
            const bpm = deck.track && deck.track.bpm ? deck.track.bpm : 0;
            return bpm * this._effectiveRate(deck);
        }

        _beatPeriod(deck) {
            const track = deck.track;
            if (!track) return null;
            if (track.bpm > 0) return 60 / track.bpm;
            const beats = track.beat_times;
            if (beats && beats.length > 3) {
                const diffs = [];
                for (let i = 1; i < beats.length; i++) {
                    const d = beats[i] - beats[i - 1];
                    if (d > 0.05) diffs.push(d);
                }
                if (diffs.length) {
                    diffs.sort((a, b) => a - b);
                    const median = diffs[Math.floor(diffs.length / 2)];
                    if (median > 0.05) return median;
                }
            }
            return null;
        }

        _beatAnchor(deck, period) {
            const track = deck.track;
            if (!track) return 0;
            if (typeof track.beat_anchor === 'number' && track.beat_anchor > 0 && period) {
                let a = track.beat_anchor % period;
                if (a < 0) a += period;
                return a;
            }
            const beats = track.beat_times;
            if (!beats || !beats.length || !period) return 0;
            let sx = 0, sy = 0;
            for (let i = 0; i < beats.length; i++) {
                const ang = 2 * Math.PI * beats[i] / period;
                sx += Math.cos(ang);
                sy += Math.sin(ang);
            }
            let ang = Math.atan2(sy, sx);
            if (ang < 0) ang += 2 * Math.PI;
            return (ang / (2 * Math.PI)) * period;
        }

        _robustPeriod(grid, idx) {
            const n = grid.length;
            if (n < 4) return null;
            const w = 16;
            const a = Math.max(0, Math.min(idx, n - 1) - w);
            const b = Math.min(n - 1, Math.max(idx, 0) + w);
            const m = b - a + 1;

            if (m >= 3) {
                let sx = 0, sy = 0, sxx = 0, sxy = 0;
                for (let i = a; i <= b; i++) {
                    const x = i, y = grid[i];
                    sx += x; sy += y; sxx += x * x; sxy += x * y;
                }
                const denom = m * sxx - sx * sx;
                const slope = denom !== 0 ? (m * sxy - sx * sy) / denom : 0;
                if (slope > 0.05) return slope;
            }

            const diffs = [];
            for (let i = 1; i < n; i++) {
                const d = grid[i] - grid[i - 1];
                if (d > 0.05) diffs.push(d);
            }
            if (diffs.length) {
                diffs.sort((p, q) => p - q);
                return diffs[Math.floor(diffs.length / 2)];
            }
            return null;
        }

        _gridInfo(deck, t) {
            const track = deck.track;
            if (!track) return null;
            const grid = track.beat_grid;
            if (grid && grid.length >= 2) {
                const n = grid.length;
                let lo = 0;
                let interval = null;
                let p = 0;

                if (t <= grid[0]) {
                    interval = grid[1] - grid[0];
                    if (interval > 0.05) {
                        p = ((t - grid[0]) / interval) % 1;
                        if (p < 0) p += 1;
                    }
                } else if (t >= grid[n - 1]) {
                    interval = grid[n - 1] - grid[n - 2];
                    if (interval > 0.05) {
                        p = ((t - grid[n - 1]) / interval) % 1;
                        if (p < 0) p += 1;
                    }
                    lo = n - 1;
                } else {
                    let hi = n - 1;
                    while (hi - lo > 1) {
                        const mid = (lo + hi) >> 1;
                        if (grid[mid] <= t) lo = mid; else hi = mid;
                    }
                    interval = grid[hi] - grid[lo];
                    if (interval > 0.05) {
                        p = (t - grid[lo]) / interval;
                    }
                }

                if (interval && interval > 0.05) {
                    const period = this._robustPeriod(grid, lo) || interval;
                    return { phase: p, interval, period };
                }
            }

            const period = this._beatPeriod(deck);
            if (!period) return null;
            const anchor = this._beatAnchor(deck, period);
            let p = ((t - anchor) / period) % 1;
            if (p < 0) p += 1;
            return { phase: p, interval: period, period };
        }

        _localPeriod(deck) {
            const info = this._gridInfo(deck, this._position(deck));
            return info ? info.period : this._beatPeriod(deck);
        }

        _beatPhase(deck) {
            const info = this._gridInfo(deck, this._position(deck));
            return info ? info.phase : null;
        }

        _phraseInfo(deck, t) {
            // Position inside the track's phrase, measured in beats, accounting
            // for the detected bar downbeat.
            const track = deck.track;
            const info = this._gridInfo(deck, t);
            if (!track || !info) return null;
            const grid = track.beat_grid;
            const period = info.period || 60 / (track.bpm || 120);
            let beatFloat;
            if (grid && grid.length >= 2) {
                let lo = 0, hi = grid.length - 1;
                if (t <= grid[0]) {
                    beatFloat = (t - grid[0]) / period;
                } else if (t >= grid[hi]) {
                    beatFloat = (grid.length - 1) + (t - grid[hi]) / period;
                } else {
                    while (hi - lo > 1) {
                        const mid = (lo + hi) >> 1;
                        if (grid[mid] <= t) lo = mid; else hi = mid;
                    }
                    beatFloat = lo + (t - grid[lo]) / (grid[hi] - grid[lo]);
                }
            } else {
                beatFloat = (t - this._beatAnchor(deck, period)) / period;
            }
            const phrase = Math.max(4, parseInt(track.phrase_beats, 10) || 32);
            const down = parseInt(track.downbeat_offset, 10) || 0;
            let b = (beatFloat - down) % phrase;
            if (b < 0) b += phrase;
            return { beat: b, phrase, period, phase: info.phase, interval: info.interval };
        }

        _nudgeGrid(i, dir) {
            const deck = this.decks[i];
            if (!deck.track) return;
            const period = this._localPeriod(deck) || 0.5;
            this._applyGridEdit(i, { action: 'shift', value: (period / 16) * dir });
        }

        _setGridBpm(i) {
            const deck = this.decks[i];
            if (!deck.track) return;
            const input = this.gridBpm[i];
            const val = input ? parseFloat(input.value) : NaN;
            if (!val || val <= 0) {
                this._setHint('Введите BPM');
                return;
            }
            this._applyGridEdit(i, { action: 'set_bpm', value: val });
        }

        _applyGridEdit(i, body) {
            const deck = this.decks[i];
            if (!deck.track) return;
            const id = deck.track.id;
            const url = deck.track.url;

            fetch(`/api/tracks/${encodeURIComponent(id)}/grid`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            })
                .then(r => r.json().then(d => ({ ok: r.ok, d })))
                .then(({ ok, d }) => {
                    if (!ok) throw new Error(d.error || 'Grid error');
                    deck.track = Object.assign({}, d, { url });
                    if (this.tm.tracks && typeof this.tm.tracks.set === 'function') {
                        this.tm.tracks.set(id, d);
                    }
                    deck.syncedTo = null;
                    if (this.syncBtns[i]) this.syncBtns[i].classList.remove('active');
                    if (this.gridBpm[i] && d.bpm != null) this.gridBpm[i].value = d.bpm;
                    this._updateMeta();
                    this._setHint(`Beatgrid: ${d.bpm} BPM, битов: ${(d.beat_grid || []).length}`);
                })
                .catch(err => this._setHint('Beatgrid: ' + err.message));
        }

        syncDeck(i) {
            const tgt = this.decks[i];
            const ref = this.decks[1 - i];
            this._ensureCtx();

            if (!tgt.track || !ref.track || !tgt.buffer || !ref.buffer) {
                this._setHint('Загрузите треки в обе деки и запустите их');
                return;
            }

            const label = i === 0 ? 'A' : 'B';
            const refLabel = i === 0 ? 'B' : 'A';

            if (tgt.syncedTo === 1 - i) {
                tgt.syncedTo = null;
                tgt.pll = 1;
                this._applyEffectiveRate(tgt);
                if (this.syncBtns[i]) this.syncBtns[i].classList.remove('active');
                this._setHint(`Deck ${label}: синхронизация отключена`);
                return;
            }

            const refPos = this._position(ref);
            const tgtPos = this._position(tgt);
            const gRef = this._gridInfo(ref, refPos);
            const gTgt = this._gridInfo(tgt, tgtPos);

            if (gRef && gTgt) {
                // Tempo: target's beat duration -> reference's (at its current rate)
                const refRate = this._effectiveRate(ref);
                let rate = (gTgt.period / gRef.period) * refRate;
                rate = Math.min(1.15, Math.max(0.85, rate));
                tgt.rate = rate;
                tgt.pitch = 0;
                tgt.pll = 1;
                if (this.pitchSliders[i]) this.pitchSliders[i].value = 0;
                if (this.pitchLabels[i]) this.pitchLabels[i].textContent = '+0.0%';
                if (this.syncBtns[i]) {
                    this.syncBtns[i].classList.toggle('active', Math.abs(rate - 1) > 0.001);
                }
            }

            // Phase alignment: beat-sync or phrase-sync
            const usePhrase = this.phraseCheckbox && this.phraseCheckbox.checked;
            let delta = 0;
            let phraseBeats = 0;

            if (usePhrase) {
                const pRef = this._phraseInfo(ref, refPos);
                const pTgt = this._phraseInfo(tgt, tgtPos);
                if (pRef && pTgt) {
                    phraseBeats = Math.min(pRef.phrase, pTgt.phrase);
                    let dB = pRef.beat - pTgt.beat;
                    while (dB > phraseBeats / 2) dB -= phraseBeats;
                    while (dB < -phraseBeats / 2) dB += phraseBeats;
                    delta = dB * gTgt.period;
                }
            } else if (gRef && gTgt) {
                let dPhase = gRef.phase - gTgt.phase;
                while (dPhase > 0.5) dPhase -= 1;
                while (dPhase < -0.5) dPhase += 1;
                delta = dPhase * gTgt.interval;
            }

            // Apply tempo before positioning so the position math uses it
            this._applyEffectiveRate(tgt);

            let newPos = tgtPos + delta;
            const dur = this._duration(tgt);
            if (newPos < 0) {
                newPos += usePhrase && phraseBeats
                    ? phraseBeats * gTgt.period
                    : (gTgt ? gTgt.interval : 0);
            }
            if (newPos < 0) newPos = 0;
            if (dur && newPos >= dur) newPos = Math.max(0, dur - 0.05);

            this._seek(tgt, newPos, false);

            tgt.syncedTo = 1 - i;
            ref.syncedTo = null;

            if (ref.playing && !tgt.playing) {
                this._startSource(tgt, this._position(tgt), this.ctx.currentTime + 0.004);
                this._setPlayState(i, true);
            }

            this._updateMeta();
            this._setHint(usePhrase
                ? `Deck ${label} подогнан по фразе под ${refLabel}: ${Number(ref.track.bpm || 0).toFixed(1)} BPM, темп ×${(tgt.rate || 1).toFixed(3)}`
                : `Deck ${label} подогнан под ${refLabel}: ${Number(ref.track.bpm || 0).toFixed(1)} BPM, темп ×${(tgt.rate || 1).toFixed(3)}`);
        }

        _pll() {
            const now = performance.now();
            if (now - this._lastSyncCheck < 100) return;
            this._lastSyncCheck = now;

            this.decks.forEach((deck, i) => {
                if (deck.syncedTo == null) return;
                const ref = this.decks[deck.syncedTo];
                if (!deck.track || !ref || !ref.track) return;
                if (!deck.playing || !ref.playing) return;
                if (!deck.buffer || !ref.buffer) return;

                const gRef = this._gridInfo(ref, this._position(ref));
                const gTgt = this._gridInfo(deck, this._position(deck));
                if (!gRef || !gTgt) return;

                let dPhase = gRef.phase - gTgt.phase;
                while (dPhase > 0.5) dPhase -= 1;
                while (dPhase < -0.5) dPhase += 1;

                // Fractional correction: close the phase gap over ~4 beats,
                // clamped to +/-0.8% so tempo stays musically transparent.
                let corr = -dPhase / 4.0;
                corr = Math.max(-0.008, Math.min(0.008, corr));

                // Dead-band: ignore tiny errors (< ~1.5% of beat)
                if (Math.abs(dPhase) < 0.015) corr = 0;

                const targetPll = 1 + corr;
                if (Math.abs((deck.pll || 1) - targetPll) > 0.0004) {
                    deck.pll = targetPll;
                    this._applyEffectiveRate(deck);
                }
            });
        }

        _tick() {
            requestAnimationFrame(() => this._tick());
            if (!this.ctx) return;

            this.decks.forEach((deck, i) => {
                if (!deck.track) return;

                // Adopt scheduled loop anchor once its time arrives
                const nowCtx = this.ctx.currentTime;
                if (deck.playing && deck.loopScheduledFor != null && nowCtx >= deck.loopScheduledFor) {
                    deck.loopScheduledFor = null;
                    deck.prevAnchor = null;
                    this._scheduleLoop(deck);
                }

                const pos = this._position(deck);
                const dur = this._duration(deck);

                // End of track
                if (deck.playing && dur && pos >= dur - 0.02) {
                    this._stopAllSources(deck);
                    deck.playing = false;
                    deck.anchor = { pos: dur, time: this.ctx.currentTime, rate: this._effectiveRate(deck) };
                    this._setPlayState(i, false);
                    deck.syncedTo = null;
                }

                const marker = deck.marker;
                if (marker && !deck.dragging) {
                    const angle = ((pos * 180) % 360);
                    marker.style.transform = `rotate(${angle}deg)`;
                }
                if (this.times[i]) this.times[i].textContent = formatTime(pos);
                if (this.rems[i]) {
                    this.rems[i].textContent = dur ? `-${formatTime(Math.max(0, dur - pos))}` : '-0:00';
                }

                if (deck.analyser && deck.data && this.vus[i]) {
                    deck.analyser.getByteTimeDomainData(deck.data);
                    let sum = 0;
                    for (let k = 0; k < deck.data.length; k++) {
                        const v = (deck.data[k] - 128) / 128;
                        sum += v * v;
                    }
                    const rms = Math.sqrt(sum / deck.data.length);
                    const level = Math.min(100, rms * 250);
                    this.vus[i].style.width = `${level.toFixed(0)}%`;
                }
            });

            if (this.masterAnalyser && this.masterData && this.masterVu) {
                this.masterAnalyser.getByteTimeDomainData(this.masterData);
                let sum = 0;
                for (let k = 0; k < this.masterData.length; k++) {
                    const v = (this.masterData[k] - 128) / 128;
                    sum += v * v;
                }
                const level = Math.min(100, Math.sqrt(sum / this.masterData.length) * 250);
                this.masterVu.style.width = `${level.toFixed(0)}%`;
            }

            const now = performance.now();
            if (now - (this._lastWaveDraw || 0) > 80) {
                this._lastWaveDraw = now;
                this.decks.forEach((deck, i) => {
                    this._drawWave(deck, this.waveCanvasesTop[i], i === 0);
                    this._drawWave(deck, this.waveCanvasesDeck[i], i === 0);
                });
            }

            this._pll();
        }

        _bindWave(i, el) {
            if (!el) return;
            el.addEventListener('click', e => {
                const deck = this.decks[i];
                if (!deck.track || !deck.buffer) return;
                const rect = el.getBoundingClientRect();
                const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const dur = this._duration(deck);
                if (dur) this._seek(deck, frac * dur, true);
                deck.syncedTo = null;
            });
        }

        _drawWave(deck, canvas, isA) {
            if (!canvas) return;
            const ctx = canvas.getContext('2d');
            const w = canvas.width;
            const h = canvas.height;
            ctx.clearRect(0, 0, w, h);
            const track = deck.track;
            if (!track) return;

            const dur = this._duration(deck) || track.duration || 0;
            const cur = this._position(deck);
            const frac = dur ? Math.min(1, cur / dur) : 0;
            const wave = track.waveform || [];
            const played = isA ? '#00d2ff' : '#ff4d6d';
            const dim = isA ? 'rgba(0,210,255,0.22)' : 'rgba(255,77,109,0.22)';

            if (wave.length) {
                const bw = w / wave.length;
                for (let i = 0; i < wave.length; i++) {
                    const amp = Math.max(0.02, wave[i] || 0);
                    const bh = Math.max(1, amp * (h - 6));
                    const x = i * bw;
                    const y = (h - bh) / 2;
                    ctx.fillStyle = (i / wave.length) <= frac ? played : dim;
                    ctx.fillRect(x, y, Math.max(1, bw - 0.5), bh);
                }
            } else {
                ctx.fillStyle = dim;
                ctx.fillRect(0, h / 2 - 1, w, 2);
            }

            const grid = track.beat_grid;
            if (grid && grid.length >= 2 && dur) {
                const stride = Math.max(1, Math.ceil(grid.length / 200));
                ctx.fillStyle = 'rgba(255,255,255,0.12)';
                for (let k = 0; k < grid.length; k += stride) {
                    const x = (grid[k] / dur) * w;
                    if (x > w) break;
                    ctx.fillRect(x, 0, 1, h);
                }
            }

            if (deck.loop && dur) {
                const x1 = (deck.loop.start / dur) * w;
                const x2 = (deck.loop.end / dur) * w;
                ctx.fillStyle = 'rgba(255,200,50,0.18)';
                ctx.fillRect(x1, 0, Math.max(1, x2 - x1), h);
            }

            const px = frac * w;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(Math.max(0, px - 1), 0, 2, h);
        }

        _updateMeta() {
            this.decks.forEach((deck, i) => {
                const track = deck.track;
                if (this.titles[i]) {
                    if (deck.loading) {
                        this.titles[i].textContent = track ? `${track.original_filename || track.filename} (загрузка...)` : '—';
                    } else {
                        this.titles[i].textContent = track ? (track.original_filename || track.filename) : '—';
                    }
                }
                if (this.bpms[i]) {
                    if (track && track.bpm) {
                        const eff = this._effectiveBpm(deck);
                        this.bpms[i].textContent = Math.abs(eff - track.bpm) > 0.05
                            ? `${Number(track.bpm).toFixed(1)}→${eff.toFixed(1)} BPM`
                            : `${Number(track.bpm).toFixed(1)} BPM`;
                    } else {
                        this.bpms[i].textContent = '— BPM';
                    }
                }
                if (this.keys[i]) {
                    this.keys[i].textContent = (track && track.key) ? track.key : '—';
                }
                if (this.metas[i]) {
                    if (!track) {
                        this.metas[i].textContent = '—';
                    } else {
                        const dur = this._duration(deck);
                        const pos = this._position(deck);
                        this.metas[i].textContent =
                            `${track.bpm ? Number(track.bpm).toFixed(1) : '—'} BPM · ×${(deck.rate || 1).toFixed(3)} · ` +
                            `${formatTime(pos)} / ${isFinite(dur) ? formatTime(dur) : '--:--'}`;
                    }
                }
            });
        }
    }

    global.LiveMixer = LiveMixer;
})(window);
