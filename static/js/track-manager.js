(function (global) {
    'use strict';

    class TrackManager {
        constructor() {
            this.tracks = new Map();      // id -> track metadata
            this.queue = [];              // ordered track ids
            this.fileUrls = new Map();    // id -> local object URL (for playback)
            this.listeners = [];
        }

        onChange(cb) {
            this.listeners.push(cb);
            return () => {
                this.listeners = this.listeners.filter(fn => fn !== cb);
            };
        }

        _emit() {
            this.listeners.forEach(cb => {
                try { cb(this); } catch (e) { console.error(e); }
            });
        }

        async _get(url) {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
            return res.json();
        }

        async refresh() {
            const [tracks, queue] = await Promise.all([
                this._get('/api/tracks/'),
                this._get('/api/tracks/queue')
            ]);
            this.tracks.clear();
            tracks.forEach(t => this.tracks.set(t.id, t));
            this.queue = queue.map(t => t.id);
            this._emit();
        }

        async upload(file) {
            const form = new FormData();
            form.append('file', file);

            const res = await fetch('/api/tracks/upload', { method: 'POST', body: form });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);

            // Browser keeps an object URL so the file can be played immediately
            const url = URL.createObjectURL(file);
            this.fileUrls.set(data.id, url);
            this.tracks.set(data.id, data);
            if (!this.queue.includes(data.id)) this.queue.push(data.id);
            this._emit();
            return data;
        }

        async uploadMany(files, onProgress) {
            const results = [];
            let i = 0;
            for (const file of files) {
                i++;
                if (onProgress) onProgress(i, files.length, file.name);
                try {
                    const track = await this.upload(file);
                    results.push({ ok: true, track, file });
                } catch (err) {
                    results.push({ ok: false, file, error: err.message });
                }
            }
            return results;
        }

        async remove(id) {
            const res = await fetch(`/api/tracks/${encodeURIComponent(id)}`, { method: 'DELETE' });
            if (!res.ok && res.status !== 404) {
                throw new Error(`Delete failed (${res.status})`);
            }
            const url = this.fileUrls.get(id);
            if (url) URL.revokeObjectURL(url);
            this.fileUrls.delete(id);
            this.tracks.delete(id);
            this.queue = this.queue.filter(qid => qid !== id);
            this._emit();
        }

        async clear() {
            const ids = Array.from(this.tracks.keys());
            for (const id of ids) {
                try { await this.remove(id); } catch (e) { /* continue */ }
            }
        }

        getOrderedTracks() {
            return this.queue
                .filter(id => this.tracks.has(id))
                .map(id => Object.assign({}, this.tracks.get(id), {
                    // Prefer the local object URL (instant, works even offline),
                    // otherwise fall back to the server-side streaming endpoint.
                    url: this.fileUrls.get(id) ||
                         `/api/tracks/${encodeURIComponent(id)}/audio`
                }));
        }

        get(id) {
            return this.tracks.get(id) || null;
        }

        get length() {
            return this.queue.length;
        }
    }

    global.TrackManager = TrackManager;
})(window);
