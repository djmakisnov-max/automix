(function (global) {
    'use strict';

    class MixerControls {
        constructor(trackManager) {
            this.tm = trackManager;
            this.crossfadeSlider = document.getElementById('crossfade-slider');
            this.crossfadeValue = document.getElementById('crossfade-value');
            this.masterSlider = document.getElementById('master-volume');
            this.masterValue = document.getElementById('volume-value');
            this.tempoSlider = document.getElementById('tempo-slider');
            this.tempoValue = document.getElementById('tempo-value');

            // Callbacks wired up by AudioPlayer
            this.onVolumeChange = null;
            this.onTempoChange = null;

            this._bind();
            this._updateLabels();
        }

        _bind() {
            if (this.crossfadeSlider) {
                this.crossfadeSlider.addEventListener('input', () => {
                    this.crossfadeValue.textContent = `${this.crossfade} сек`;
                });
            }
            if (this.masterSlider) {
                this.masterSlider.addEventListener('input', () => {
                    this.masterValue.textContent = `${this.masterSlider.value}%`;
                    if (this.onVolumeChange) this.onVolumeChange(this.volume);
                });
            }
            if (this.tempoSlider) {
                this.tempoSlider.addEventListener('input', () => {
                    const v = this.tempo;
                    this.tempoValue.textContent = `${v > 0 ? '+' : ''}${v}%`;
                    if (this.onTempoChange) this.onTempoChange(v);
                });
            }
        }

        _updateLabels() {
            if (this.crossfadeValue) this.crossfadeValue.textContent = `${this.crossfade} сек`;
            if (this.masterValue) this.masterValue.textContent = `${this.masterSlider.value}%`;
            if (this.tempoValue) {
                const v = this.tempo;
                this.tempoValue.textContent = `${v > 0 ? '+' : ''}${v}%`;
            }
        }

        get crossfade() {
            return parseFloat(this.crossfadeSlider && this.crossfadeSlider.value) || 8;
        }

        get volume() {
            return (parseInt(this.masterSlider && this.masterSlider.value, 10) || 0) / 100;
        }

        get tempo() {
            return parseFloat(this.tempoSlider && this.tempoSlider.value) || 0;
        }

        async _post(url, body) {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body || {})
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
            return data;
        }

        normalize() {
            return this._post('/api/mixer/normalize');
        }

        beatMatch() {
            return this._post('/api/mixer/beat-match');
        }

        mixAll() {
            return this._post('/api/mixer/mix');
        }

        overlay(baseId, overlayId, opts) {
            return this._post('/api/mixer/overlay', Object.assign({
                base_track: baseId,
                overlay_track: overlayId
            }, opts || {}));
        }

        crossfadeBetween(trackA, trackB, duration) {
            return this._post('/api/mixer/crossfade', {
                track_a: trackA,
                track_b: trackB,
                duration: duration !== undefined ? duration : this.crossfade
            });
        }
    }

    global.MixerControls = MixerControls;
})(window);
