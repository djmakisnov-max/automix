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
        const liveMixer = new LiveMixer(tm);

        window.Automix = { tm, liveMixer };

        const trackList = document.getElementById('track-list');
        const queueCount = document.getElementById('queue-count');

        function renderTracks() {
            if (!trackList) return;
            const tracks = tm.getOrderedTracks();
            if (queueCount) queueCount.textContent = tracks.length;

            if (!tracks.length) {
                trackList.innerHTML = '<p class="placeholder-text">Нет треков. Добавьте файлы, затем отправьте их в Deck A или Deck B.</p>';
                return;
            }

            trackList.innerHTML = '';
            tracks.forEach((track, idx) => {
                const item = document.createElement('div');
                item.className = 'track-item';
                item.dataset.id = track.id;

                const info = document.createElement('div');
                info.className = 'track-info';
                info.innerHTML = `
                    <div class="name">${idx + 1}. ${escapeHtml(track.original_filename || track.filename)}</div>
                    <div class="meta">
                        <span>${formatTime(track.duration)}</span>
                        <span>${track.bpm ? track.bpm + ' BPM' : '—'}</span>
                        <span>${escapeHtml(track.key || '—')}</span>
                        ${track.lufs ? `<span>${Number(track.lufs).toFixed(1)} LUFS</span>` : ''}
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
                        liveMixer.loadToDeck(key, track.id);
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
                    } catch (err) {
                        showMessage(err.message, 'error');
                    }
                });

                item.appendChild(info);
                item.appendChild(loadBtns);
                item.appendChild(removeBtn);
                trackList.appendChild(item);
            });
        }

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

        // ---- Initial load ----
        renderTracks();
        tm.refresh().catch(err => {
            showMessage('Не удалось загрузить треки: ' + err.message, 'error');
        });
    });
})();
