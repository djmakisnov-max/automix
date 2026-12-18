(function (global) {
    'use strict';

    class Visualizer {
        constructor(canvas) {
            this.canvas = canvas;
            this.ctx = canvas.getContext('2d');
            this.analyser = null;
            this.dataArray = null;
            this.mode = 'waveform';

            this._bindTabs();
            this._loop();
        }

        _bindTabs() {
            const tabs = document.querySelectorAll('.viz-tab');
            tabs.forEach(tab => {
                tab.addEventListener('click', () => {
                    tabs.forEach(t => t.classList.remove('active'));
                    tab.classList.add('active');
                    this.mode = tab.dataset.mode || 'waveform';
                });
            });
        }

        setAnalyser(analyser) {
            this.analyser = analyser;
            this.dataArray = new Uint8Array(analyser.frequencyBinCount);
        }

        _loop() {
            requestAnimationFrame(() => this._loop());
            this._draw();
        }

        _draw() {
            const { ctx, canvas } = this;
            const w = canvas.width;
            const h = canvas.height;
            ctx.clearRect(0, 0, w, h);

            if (!this.analyser || !this.dataArray) {
                this._drawIdle(w, h);
                return;
            }

            if (this.mode === 'spectrum') {
                this.analyser.getByteFrequencyData(this.dataArray);
                this._drawSpectrum(w, h);
            } else {
                this.analyser.getByteTimeDomainData(this.dataArray);
                this._drawWaveform(w, h);
            }
        }

        _drawIdle(w, h) {
            const { ctx } = this;
            ctx.strokeStyle = 'rgba(100, 255, 218, 0.2)';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(0, h / 2);
            ctx.lineTo(w, h / 2);
            ctx.stroke();
        }

        _drawWaveform(w, h) {
            const { ctx, dataArray } = this;
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#64ffda';
            ctx.beginPath();

            const step = w / dataArray.length;
            for (let i = 0; i < dataArray.length; i++) {
                const v = dataArray[i] / 128.0;
                const y = (v * h) / 2;
                const x = i * step;
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.stroke();
        }

        _drawSpectrum(w, h) {
            const { ctx, dataArray } = this;
            const barCount = 64;
            const barWidth = w / barCount;

            for (let i = 0; i < barCount; i++) {
                const value = dataArray[i];
                const barHeight = (value / 255) * h;

                const gradient = ctx.createLinearGradient(0, h, 0, h - barHeight);
                gradient.addColorStop(0, '#3a7bd5');
                gradient.addColorStop(1, '#64ffda');

                ctx.fillStyle = gradient;
                ctx.fillRect(i * barWidth + 1, h - barHeight, barWidth - 2, barHeight);
            }
        }
    }

    global.Visualizer = Visualizer;
})(window);
