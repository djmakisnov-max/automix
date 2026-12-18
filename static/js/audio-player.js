(function (global) {
    'use strict';

    /**
     * Dual-deck player. Two <audio> elements feed their own gain nodes into a
     * shared master gain -> analyser -> destination chain. Crossfades are done
     * by ramping the two gain nodes, and the analyser is exposed for the
     * Visualizer.
     */
    class AudioPlayer {
        constructor(trackManager, mixer) {
            this.tm = trackManager;
            this.mixer = mixer;

            this.audioCtx = null;
            this.masterGain = null;
            this.analyser = null;

            this.decks = [this._makeDeck(), this._makeDeck()];
            this.active = 0;
            this.currentIndex = -1;
            this.isPlaying = false;
            this.isCrossfading = false;

            this._crossfadeTimer = null;
            this._tickHandle = null;

            this._progressHandlers = [];
            this._stateHandlers = [];
            this._contextHandlers = [];

            if (this.mixer) {
                this.mixer.onVolumeChange = (v) => this.setMasterVolume(v);
                this.mixer.onTempoChange = (pct) => this.setTempo(pct);
            }
        }

        _makeDeck() {
            const audio = new Audio();
            audio.preload = 'auto';
            return { audio, source: null, gain: null };
        }

        _ensureContext() {
            if (this.audioCtx) {
                if (this.audioCtx.state === 'suspended') this.audioCtx.resume();
                return;
            }

            const Ctx = window.AudioContext || window.webkitAudioContext;
            this.audioCtx = new Ctx();

            this.masterGain = this.audioCtx.createGain();
            this.analyser = this.audioCtx.createAnalyser();
            this.analyser.fftSize = 2048;

            this.masterGain.connect(this.analyser);
            this.analyser.connect(this.audioCtx.destination);

            this.decks.forEach(deck => {
                deck.source = this.audioCtx.createMediaElementSource(deck.audio);
                deck.gain = this.audioCtx.createGain();
                deck.gain.gain.value = 0;
                deck.source.connect(deck.gain);
                deck.gain.connect(this.masterGain);
            });

            this.setMasterVolume(this.mixer ? this.mixer.volume : 0.8);

            this._contextHandlers.forEach(cb => {
                try { cb(this.analyser); } catch (e) { console.error(e); }
            });
        }

        onContextReady(cb) {
            this._contextHandlers.push(cb);
            if (this.analyser) cb(this.analyser);
        }

        getAnalyser() {
            return this.analyser;
        }

        setMasterVolume(v) {
            if (this.masterGain && this.audioCtx) {
                this.masterGain.gain.setTargetAtTime(v, this.audioCtx.currentTime, 0.02);
            }
        }

        setTempo(pct) {
            const deck = this.decks[this.active];
            if (deck && deck.audio) {
                deck.audio.playbackRate = 1 + pct / 100;
            }
        }

        onProgress(cb) {
            this._progressHandlers.push(cb);
        }

        onStateChange(cb) {
            this._stateHandlers.push(cb);
        }

        _tracks() {
            return this.tm.getOrderedTracks();
        }

        _emitProgress() {
            const deck = this.decks[this.active];
            const info = {
                index: this.currentIndex,
                track: this._tracks()[this.currentIndex] || null,
                currentTime: deck.audio.currentTime || 0,
                duration: deck.audio.duration || 0,
                isPlaying: this.isPlaying
            };
            this._progressHandlers.forEach(cb => {
                try { cb(info); } catch (e) { console.error(e); }
            });
        }

        _emitState() {
            const state = { isPlaying: this.isPlaying, index: this.currentIndex };
            this._stateHandlers.forEach(cb => {
                try { cb(state); } catch (e) { console.error(e); }
            });
        }

        _loadDeck(deck, index, startGain) {
            const track = this._tracks()[index];
            if (!track) throw new Error('Track not found in queue');
            if (!track.url) {
                throw new Error('Audio unavailable for this track — re-upload it to play in this session');
            }
            deck.audio.src = track.url;
            deck.audio.currentTime = 0;
            if (deck.gain) deck.gain.gain.value = startGain;
            return track;
        }

        async play(index) {
            this._ensureContext();
            if (this.audioCtx.state === 'suspended') await this.audioCtx.resume();

            const tracks = this._tracks();
            if (!tracks.length) throw new Error('Queue is empty');

            const idx = (index === undefined || index === null)
                ? (this.currentIndex >= 0 ? this.currentIndex : 0)
                : index;

            const deck = this.decks[this.active];
            const other = this.decks[1 - this.active];

            this._cancelCrossfade();
            other.audio.pause();
            if (other.gain) other.gain.gain.value = 0;

            this._loadDeck(deck, idx, 1);
            this.currentIndex = idx;
            deck.audio.playbackRate = 1 + (this.mixer ? this.mixer.tempo / 100 : 0);

            await deck.audio.play();
            this.isPlaying = true;
            this._startTick();
            this._emitState();
        }

        async pause() {
            if (!this.audioCtx) return;
            this.decks[this.active].audio.pause();
            this.isPlaying = false;
            this._emitState();
        }

        async resume() {
            if (this.currentIndex < 0) return this.play(0);
            this._ensureContext();
            if (this.audioCtx.state === 'suspended') await this.audioCtx.resume();

            const deck = this.decks[this.active];
            deck.audio.playbackRate = 1 + (this.mixer ? this.mixer.tempo / 100 : 0);
            await deck.audio.play();
            this.isPlaying = true;
            this._startTick();
            this._emitState();
        }

        stop() {
            this._cancelCrossfade();
            this.decks.forEach(d => {
                d.audio.pause();
                d.audio.currentTime = 0;
                if (d.gain) d.gain.gain.value = 0;
            });
            this.currentIndex = -1;
            this.isPlaying = false;
            this._emitState();
            this._emitProgress();
        }

        async next() {
            const tracks = this._tracks();
            if (!tracks.length) return;
            return this.play((this.currentIndex + 1) % tracks.length);
        }

        async previous() {
            const tracks = this._tracks();
            if (!tracks.length) return;
            return this.play((this.currentIndex - 1 + tracks.length) % tracks.length);
        }

        async seek(fraction) {
            const deck = this.decks[this.active];
            if (!deck.audio.duration) return;
            const clamped = Math.max(0, Math.min(1, fraction));
            deck.audio.currentTime = deck.audio.duration * clamped;
        }

        _startTick() {
            if (this._tickHandle) return;
            this._tickHandle = setInterval(() => this._tick(), 100);
        }

        _cancelCrossfade() {
            if (this._crossfadeTimer) {
                clearTimeout(this._crossfadeTimer);
                this._crossfadeTimer = null;
            }
            this.isCrossfading = false;
        }

        _tick() {
            if (!this.isPlaying) return;

            const deck = this.decks[this.active];
            const audio = deck.audio;
            this._emitProgress();

            if (!audio.duration || isNaN(audio.duration)) return;

            const tracks = this._tracks();
            const remaining = audio.duration - audio.currentTime;
            const cf = this.mixer ? this.mixer.crossfade : 8;

            if (!this.isCrossfading && this.currentIndex < tracks.length - 1) {
                if (remaining <= cf && remaining > 0) {
                    this._startCrossfade(cf);
                }
            }

            if (audio.ended && !this.isCrossfading) {
                if (this.currentIndex < tracks.length - 1) {
                    this.play(this.currentIndex + 1).catch(err => console.error(err));
                } else {
                    this.isPlaying = false;
                    this._emitState();
                }
            }
        }

        _startCrossfade(cf) {
            const nextIndex = this.currentIndex + 1;
            const tracks = this._tracks();
            if (!tracks[nextIndex] || !tracks[nextIndex].url) return;

            const deckA = this.decks[this.active];
            const deckB = this.decks[1 - this.active];
            const ctx = this.audioCtx;
            const now = ctx.currentTime;

            try {
                this._loadDeck(deckB, nextIndex, 0);
            } catch (e) {
                return;
            }

            deckB.audio.playbackRate = 1 + (this.mixer ? this.mixer.tempo / 100 : 0);
            deckB.audio.play().catch(() => {});

            deckB.gain.gain.cancelScheduledValues(now);
            deckB.gain.gain.setValueAtTime(0, now);
            deckB.gain.gain.linearRampToValueAtTime(1, now + cf);

            deckA.gain.gain.cancelScheduledValues(now);
            deckA.gain.gain.setValueAtTime(deckA.gain.gain.value, now);
            deckA.gain.gain.linearRampToValueAtTime(0, now + cf);

            this.active = 1 - this.active;
            this.currentIndex = nextIndex;
            this.isCrossfading = true;

            this._crossfadeTimer = setTimeout(() => {
                deckA.audio.pause();
                if (deckA.gain) deckA.gain.gain.value = 0;
                this.isCrossfading = false;
                this._crossfadeTimer = null;
            }, cf * 1000 + 150);

            this._emitState();
        }
    }

    global.AudioPlayer = AudioPlayer;
})(window);
