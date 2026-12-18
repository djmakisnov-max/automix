(function () {
    'use strict';

    function formatTime(sec) {
        if (!isFinite(sec) || sec < 0) sec = 0;
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    function showMessage(text, type) {
        const box = document.getElementById('upload-messages');
        if (!box) return;
        const el = document.createElement('div');
        el.className = `message ${type || 'info'}`;
        el.textContent = text;
        box.appendChild(el);
        setTimeout(() => el.remove(), 5000);
    }

    document.addEventListener('DOMContentLoaded', () => {
        const tm = new TrackManager();
        const mixer = new MixerControls(tm);
        const player = new AudioPlayer(tm, mixer);
        const visualizer = new Visualizer(document.getElementById('visualizer-canvas'));
        const liveMixer = new LiveMixer(tm);

        window.Automix = { tm, mixer, player, visualizer, liveMixer };

        const trackList = document.getElementById('track-list');
        const queueCount = document.getElementById('queue-count');
        const btnMixAll = document.getElementById('btn-mix-all');
        const baseSelect = document.getElementById('overlay-base');
        const overlaySelect = document.getElementById('overlay-track');
        const btnOverlay = document.getElementById('btn-overlay');
        const autoCheckbox = document.getElementById('overlay-auto');
        const overlayPosition = document.getElementById('overlay-position');
        const overlayGain = document.getElementById('overlay-gain');
        const progressFill = document.getElementById('progress-fill');
        const progressBar = document.getElementById('progress-bar');
        const currentTimeEl = document.getElementById('current-time');
        const totalDurationEl = document.getElementById('total-duration');
        const controlBtns = ['btn-play', 'btn-pause', 'btn-stop', 'btn-prev', 'btn-next']
            .map(id => document.getElementById(id));

        // Connect the visualizer once the audio graph is alive
        player.onContextReady(analyser => visualizer.setAnalyser(analyser));

        function renderTracks() {
            const tracks = tm.getOrderedTracks();
            queueCount.textContent = tracks.length;
            btnMixAll.disabled = tracks.length < 2;

            if (!tracks.length) {
                trackList.innerHTML = '<p class="placeholder-text">Нет треков. Загрузите файлы.</p>';
            } else {
                trackList.innerHTML = '';
                tracks.forEach((track, idx) => {
                    const item = document.createElement('div');
                    item.className = 'track-item' + (idx === player.currentIndex ? ' is-current' : '');
                    item.dataset.id = track.id;

                    const tempoTag = track.is_beat_matched
                        ? `<span class="tag beat-matched">beat ${track.tempo_adjustment > 0 ? '+' : ''}${Number(track.tempo_adjustment || 0).toFixed(1)}%</span>`
                        : '';

                    const info = document.createElement('div');
                    info.className = 'track-info';
                    info.innerHTML = `
                        <div class="name">${idx + 1}. ${escapeHtml(track.original_filename || track.filename)}</div>
                        <div class="meta">
                            <span>${formatTime(track.duration)}</span>
                            <span>${track.bpm ? track.bpm + ' BPM' : '—'}</span>
                            <span>${escapeHtml(track.key || '—')}</span>
                            <span>${track.volume_db != null ? track.volume_db + ' dB' : ''}</span>
                        </div>
                        <div class="track-tags">
                            ${track.is_normalized ? '<span class="tag normalized">normalized</span>' : ''}
                            ${tempoTag}
                        </div>`;

                    const loadBtns = document.createElement('div');
                    loadBtns.className = 'track-load-btns';
                    [['a', 'A', 'Загрузить в Deck A'], ['b', 'B', 'Загрузить в Deck B']].forEach(([key, label, title]) => {
                        const lb = document.createElement('button');
                        lb.className = 'track-load';
                        lb.textContent = label;
                        lb.title = title;
                        lb.addEventListener('click', (e) => {
                            e.stopPropagation();
                            if (liveMixer) liveMixer.loadToDeck(key, track.id);
                        });
                        loadBtns.appendChild(lb);
                    });

                    const removeBtn = document.createElement('button');
                    removeBtn.className = 'track-remove';
                    removeBtn.title = 'Удалить';
                    removeBtn.textContent = '✕';
                    removeBtn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        try {
                            await tm.remove(track.id);
                            if (idx === player.currentIndex) player.stop();
                        } catch (err) {
                            showMessage(err.message, 'error');
                        }
                    });

                    item.appendChild(info);
                    item.appendChild(loadBtns);
                    item.appendChild(removeBtn);
                    item.addEventListener('dblclick', () => {
                        player.play(idx).catch(err => showMessage(err.message, 'error'));
                    });

                    trackList.appendChild(item);
                });
            }

            const hasTracks = tracks.length > 0;
            controlBtns.forEach(btn => {
                if (btn) btn.disabled = !hasTracks;
            });

            populateOverlaySelects(tracks);
        }

        function populateOverlaySelects(tracks) {
            const prevBase = baseSelect.value;
            const prevOverlay = overlaySelect.value;
            const options = tracks
                .map((t, i) => `<option value="${t.id}">${i + 1}. ${escapeHtml(t.original_filename || t.filename)}</option>`)
                .join('');

            baseSelect.innerHTML = options;
            overlaySelect.innerHTML = options;

            if (prevBase && tracks.some(t => t.id === prevBase)) baseSelect.value = prevBase;
            if (prevOverlay && tracks.some(t => t.id === prevOverlay)) overlaySelect.value = prevOverlay;

            if (tracks.length > 1 && (!overlaySelect.value || overlaySelect.value === baseSelect.value)) {
                const alt = tracks.find(t => t.id !== baseSelect.value);
                overlaySelect.value = alt ? alt.id : '';
            }

            btnOverlay.disabled = !(tracks.length >= 2 && baseSelect.value &&
                overlaySelect.value && baseSelect.value !== overlaySelect.value);
        }

        [baseSelect, overlaySelect].forEach(sel => {
            sel.addEventListener('change', () => {
                btnOverlay.disabled = !(baseSelect.value && overlaySelect.value &&
                    baseSelect.value !== overlaySelect.value);
            });
        });

        function syncOverlayInputs() {
            const auto = autoCheckbox.checked;
            overlayPosition.disabled = auto;
            overlayGain.disabled = auto;
        }
        autoCheckbox.addEventListener('change', syncOverlayInputs);
        syncOverlayInputs();

        tm.onChange(renderTracks);

        // ---- Upload ----
        const fileInput = document.getElementById('file-input');
        const uploadArea = document.getElementById('upload-area');
        const uploadStatus = document.getElementById('upload-status');

        async function handleFiles(fileList) {
            const files = Array.from(fileList || []);
            if (!files.length) return;

            uploadStatus.textContent = `Загрузка ${files.length} файл(ов)...`;
            const results = await tm.uploadMany(files, (i, total, name) => {
                uploadStatus.textContent = `Загрузка ${i}/${total}: ${name}`;
            });

            let ok = 0;
            results.forEach(r => {
                if (r.ok) {
                    ok++;
                    showMessage(`✓ ${r.file.name}`, 'success');
                } else {
                    showMessage(`✗ ${r.file.name}: ${r.error}`, 'error');
                }
            });

            uploadStatus.textContent = `Готово: загружено ${ok}/${files.length}`;
            fileInput.value = '';
        }

        fileInput.addEventListener('change', e => handleFiles(e.target.files));

        ['dragenter', 'dragover'].forEach(evt => {
            uploadArea.addEventListener(evt, e => {
                e.preventDefault();
                uploadArea.classList.add('dragover');
            });
        });
        ['dragleave', 'drop'].forEach(evt => {
            uploadArea.addEventListener(evt, e => {
                e.preventDefault();
                uploadArea.classList.remove('dragover');
            });
        });
        uploadArea.addEventListener('drop', e => handleFiles(e.dataTransfer.files));

        // ---- Queue actions ----
        document.getElementById('btn-normalize').addEventListener('click', async () => {
            try {
                showMessage('Нормализация...', 'info');
                const res = await mixer.normalize();
                showMessage(res.message || 'Треки нормализованы', 'success');
                await tm.refresh();
            } catch (err) {
                showMessage(err.message, 'error');
            }
        });

        document.getElementById('btn-beat-match').addEventListener('click', async () => {
            try {
                const res = await mixer.beatMatch();
                showMessage(`Beat match: опорный BPM ${res.reference_bpm}`, 'success');
                await tm.refresh();
            } catch (err) {
                showMessage(err.message, 'error');
            }
        });

        document.getElementById('btn-mix-all').addEventListener('click', async () => {
            try {
                showMessage('Сведение треков...', 'info');
                const res = await mixer.mixAll();
                renderOutput(res);
            } catch (err) {
                showMessage(err.message, 'error');
            }
        });

        document.getElementById('btn-clear-queue').addEventListener('click', async () => {
            if (!tm.length) return;
            if (!confirm('Удалить все треки из очереди?')) return;
            player.stop();
            await tm.clear();
        });

        btnOverlay.addEventListener('click', async () => {
            const baseId = baseSelect.value;
            const overlayId = overlaySelect.value;
            if (!baseId || !overlayId || baseId === overlayId) {
                showMessage('Выберите два разных трека', 'error');
                return;
            }
            const auto = autoCheckbox.checked;
            const opts = auto ? { auto: true } : {
                auto: false,
                position: parseFloat(overlayPosition.value) || 0,
                gain_db: parseFloat(overlayGain.value) || 0
            };

            try {
                showMessage(auto ? 'Авто-подгонка и наложение...' : 'Наложение треков...', 'info');
                const res = await mixer.overlay(baseId, overlayId, opts);
                renderOutput(res, 'Наложение');
                const bpm = res.tempo_adjustment_pct
                    ? ` (BPM ${res.tempo_adjustment_pct > 0 ? '+' : ''}${res.tempo_adjustment_pct}%)`
                    : '';
                showMessage('Готово: ' + (res.output || '') + bpm, 'success');
            } catch (err) {
                showMessage(err.message, 'error');
            }
        });

        function renderOutput(res, label) {
            const box = document.getElementById('output-info');
            const filename = (res.output || '').split('/').pop();
            const url = filename ? `/outputs/${encodeURIComponent(filename)}` : '#';
            const parts = [];
            if (res.track_count != null) parts.push(`Треков: ${res.track_count}`);
            if (res.tempo_adjustment_pct) parts.push(`BPM: ${res.tempo_adjustment_pct > 0 ? '+' : ''}${res.tempo_adjustment_pct}%`);
            if (res.gain_db) parts.push(`Громкость: ${res.gain_db} дБ`);
            if (res.auto && res.position != null) parts.push(`Позиция: ${res.position} с`);
            parts.push(`Длительность: ${formatTime(res.duration || 0)}`);

            box.innerHTML = `
                <div class="output-result">
                    <div class="title">${escapeHtml(label ? label + ': ' : '')}${escapeHtml(filename || 'mix')}</div>
                    <div class="details">${parts.join(' · ')}</div>
                    <a class="download-btn" href="${url}" download>⬇️ Скачать MP3</a>
                </div>`;
        }

        // ---- Playback controls ----
        document.getElementById('btn-play').addEventListener('click', () => {
            player.resume().catch(err => showMessage(err.message, 'error'));
        });
        document.getElementById('btn-pause').addEventListener('click', () => {
            player.pause();
        });
        document.getElementById('btn-stop').addEventListener('click', () => {
            player.stop();
        });
        document.getElementById('btn-next').addEventListener('click', () => {
            player.next().catch(err => showMessage(err.message, 'error'));
        });
        document.getElementById('btn-prev').addEventListener('click', () => {
            player.previous().catch(err => showMessage(err.message, 'error'));
        });

        progressBar.addEventListener('click', e => {
            const rect = progressBar.getBoundingClientRect();
            const fraction = (e.clientX - rect.left) / rect.width;
            player.seek(fraction).catch(() => {});
        });

        player.onProgress(info => {
            const pct = info.duration ? (info.currentTime / info.duration) * 100 : 0;
            progressFill.style.width = `${pct}%`;
            currentTimeEl.textContent = formatTime(info.currentTime);
            totalDurationEl.textContent = formatTime(info.duration);
        });

        player.onStateChange(() => renderTracks());

        // ---- Socket.IO status ----
        if (window.io) {
            const socket = window.io();
            socket.on('connect', () => console.log('[socket] connected'));
            socket.on('status', data => console.log('[socket]', data));
        }

        // ---- Initial load ----
        renderTracks();
        tm.refresh().catch(err => {
            showMessage('Не удалось загрузить треки: ' + err.message, 'error');
        });
    });
})();
