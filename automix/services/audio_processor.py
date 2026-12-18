import librosa
import numpy as np
import soundfile as sf
from pydub import AudioSegment
from typing import Dict, List, Tuple
import os

HOP_LENGTH = 512


class AudioProcessor:
    def __init__(self, sample_rate: int = 44100):
        self.sample_rate = sample_rate

    def load_audio(self, file_path: str) -> AudioSegment:
        """Load an audio file into a 44.1 kHz stereo AudioSegment.

        Uses soundfile (libsndfile supports MP3/WAV/FLAC/OGG natively), so
        no external ffmpeg binary is required. Resamples properly (instead
        of just relabelling the frame rate, which would change tempo) and
        falls back to pydub for formats libsndfile cannot decode.
        """
        try:
            data, sr = sf.read(file_path, dtype='float32', always_2d=True)
            if sr != self.sample_rate:
                data = librosa.resample(data.T, orig_sr=sr,
                                        target_sr=self.sample_rate).T

            if data.shape[1] == 1:
                data = np.repeat(data, 2, axis=1)
            elif data.shape[1] > 2:
                data = data[:, :2]

            pcm = np.clip(data, -1.0, 1.0)
            pcm = (pcm * 32767).astype('<i2')
            return AudioSegment(
                pcm.tobytes(),
                frame_rate=self.sample_rate,
                sample_width=2,
                channels=2,
            )
        except Exception:
            audio = AudioSegment.from_file(file_path)
            return audio.set_frame_rate(self.sample_rate).set_channels(2)

    def time_stretch(self, audio: AudioSegment, rate: float) -> AudioSegment:
        """Change tempo by ``rate`` while preserving pitch (DJ-style).

        ``rate`` > 1 speeds up (shorter), < 1 slows down (longer). Uses
        librosa's phase vocoder so the musical key is unchanged.
        """
        if abs(rate - 1.0) < 1e-4 or len(audio) == 0:
            return audio

        max_val = float(2 ** (8 * audio.sample_width - 1))
        data = np.array(audio.get_array_of_samples(), dtype=np.float32) / max_val

        if audio.channels > 1:
            data = data.reshape(-1, audio.channels)
            channels = [librosa.effects.time_stretch(data[:, c], rate=rate)
                        for c in range(audio.channels)]
            stretched = np.stack(channels, axis=1)
        else:
            stretched = librosa.effects.time_stretch(data, rate=rate)

        stretched = np.clip(stretched, -1.0, 1.0)
        pcm = (stretched * 32767).astype('<i2')
        return AudioSegment(
            pcm.tobytes(),
            frame_rate=audio.frame_rate,
            sample_width=2,
            channels=audio.channels,
        )

    def analyze_track(self, file_path: str) -> Dict:
        """Analyze a track and return metadata: BPM, duration, key, volume."""
        y, sr = librosa.load(file_path, sr=self.sample_rate, duration=None)

        # BPM detection. beat_track's tempo is frame-quantised and biased; the
        # onset-autocorrelation estimate is far more accurate for beat matching.
        tempo, beats = librosa.beat.beat_track(y=y, sr=sr)
        tempo = float(tempo)
        onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=HOP_LENGTH)
        est = self._bpm_from_onset(onset_env, sr, HOP_LENGTH)
        if est > 0:
            tempo = est

        # Duration
        duration = librosa.get_duration(y=y, sr=sr)

        # Volume (RMS in dB)
        rms = librosa.feature.rms(y=y)[0]
        volume_db = float(10 * np.log10(np.mean(rms ** 2) + 1e-10))

        # Musical key (chroma-based)
        chroma = librosa.feature.chroma_stft(y=y, sr=sr)
        key_name, key_confidence = self._detect_key(chroma)

        # Native sample rate from the file (without ffmpeg)
        try:
            sample_rate = int(sf.info(file_path).samplerate)
        except Exception:
            sample_rate = self.sample_rate

        beat_sec = librosa.frames_to_time(beats, sr=sr).tolist()
        anchor = self._compute_beat_anchor(y, sr, tempo)
        tempo_variable = self._is_tempo_variable(beat_sec)
        beat_grid = self._build_beat_grid(beat_sec, anchor, tempo, duration)

        # Constant-tempo tracks: replace the jittery tracked beats with a
        # clean metronome grid fitted to the reliable beats (robust period +
        # inlier phase). Beat trackers lose lock in intros/breakdowns and
        # jitter +/-10 ms otherwise, which makes two decks drift apart.
        grid_anchor = anchor
        uniform_fitted = False
        if not tempo_variable and len(beat_grid) >= 16:
            fit = self._fit_uniform_grid(beat_grid, duration)
            if fit is not None:
                beat_grid, period_grid, phase_grid, inlier_ratio = fit
                if inlier_ratio >= 0.5:
                    tempo = round(60.0 / period_grid, 2)
                    uniform_fitted = True

        # Snap the grid phase to the kick drum (low-frequency transient) so
        # beat-matching aligns the actual "bochka", not hats/claps/synths.
        kick_shift_ms = 0.0
        if uniform_fitted:
            flux, fps = self._kick_flux(y, sr)
            for _ in range(2):
                beats = np.array([t for t in beat_grid if 30.0 < t < duration - 30.0])
                if beats.size < 8:
                    break
                frac, contrast = self._kick_phase_frac(flux, fps, beats, period_grid)
                if contrast < 1.5 or abs(frac) <= 0.005:
                    break
                shift = frac * period_grid
                beat_grid = [round(t + shift, 4) for t in beat_grid if t + shift >= 0]
                phase_grid = (phase_grid + shift) % period_grid
                kick_shift_ms = round((kick_shift_ms or 0.0) + shift * 1000.0, 1)
            anchor = round(phase_grid, 4)
            grid_anchor = anchor

        # Downbeat (first beat of the bar) and phrase length for phrase matching
        downbeat_offset = 0
        phrase_beats = 32
        if uniform_fitted and beat_grid:
            try:
                downbeat_offset, phrase_beats = self._detect_downbeat(
                    y, sr, beat_grid, period_grid, chroma)
            except Exception:
                downbeat_offset, phrase_beats = 0, 32

        # Integrated loudness for automatic gain matching
        lufs = self._compute_lufs(y, sr)

        return {
            'bpm': round(tempo, 2),
            'duration': round(duration, 2),
            'key': key_name,
            'key_confidence': round(key_confidence, 2),
            'volume_db': round(volume_db, 2),
            'sample_rate': sample_rate,
            'beat_times': [round(t, 4) for t in (beat_grid[:50] if uniform_fitted else beat_sec[:50])],
            'beat_anchor': anchor,
            'beat_grid': beat_grid,
            'tempo_variable': tempo_variable,
            'uniform_grid': uniform_fitted,
            'kick_shift_ms': kick_shift_ms,
            'lufs': round(lufs, 2),
            'downbeat_offset': downbeat_offset,
            'phrase_beats': phrase_beats,
            'waveform': self._compute_waveform(y)
        }

    @staticmethod
    def _compute_lufs(y: np.ndarray, sr: int) -> float:
        """Integrated loudness (LUFS, ITU-R BS.1770 via pyloudnorm)."""
        if y.size == 0:
            return 0.0
        try:
            import pyloudnorm as pyln
            stereo = np.asarray(y, dtype=np.float64)
            if stereo.ndim == 1:
                stereo = np.repeat(stereo[:, None], 2, axis=1)
            meter = pyln.Meter(sr)
            value = float(meter.integrated_loudness(stereo))
            if np.isfinite(value):
                return value
        except Exception:
            pass
        rms = float(np.sqrt(np.mean(np.square(y))))
        return 20.0 * np.log10(rms + 1e-12)

    @classmethod
    def _detect_downbeat(cls, y: np.ndarray, sr: int, grid: list,
                         period: float, chroma: np.ndarray):
        """Detect the bar downbeat offset (0..3 beats) and phrase length.

        Combines beat-wise kick energy (downbeats usually carry the strongest
        kick) with harmonic change at bar boundaries (chroma changes on the
        first beat of a new bar).
        """
        arr = np.asarray(grid, dtype=np.float64)
        n = arr.size
        if n < 16 or period <= 0:
            return 0, 32

        flux, fps = cls._kick_flux(y, sr)
        win = max(1, int(round(0.025 * fps)))
        idx = np.clip((arr * fps).astype(int), 0, flux.size - 1)
        kick = np.array([float(flux[max(0, i - win):i + win + 1].max())
                         for i in idx])

        # Mean chroma per beat (chroma frames use hop 512 by default)
        chroma_fps = sr / 512.0
        beat_chroma = np.zeros((n, chroma.shape[0]))
        for i in range(n):
            a = int(arr[i] * chroma_fps)
            b = int((arr[i] + period) * chroma_fps) if i + 1 >= n else int(arr[i + 1] * chroma_fps)
            a = min(a, chroma.shape[1] - 1)
            b = max(b, a + 1)
            beat_chroma[i] = chroma[:, a:min(b, chroma.shape[1])].mean(axis=1)

        norms = np.linalg.norm(beat_chroma, axis=1, keepdims=True) + 1e-9
        beat_chroma = beat_chroma / norms

        best_offset = 0
        best_score = -1e9
        kick_mean = float(kick.mean()) + 1e-9

        for d in range(4):
            mask = ((np.arange(n) - d) % 4) == 0
            if mask.sum() < 2:
                continue
            kick_ratio = float(kick[mask].mean()) / kick_mean

            # Harmonic change at bar boundaries
            changes = 0.0
            count = 0
            for i in range(4, n - 4):
                if (i - d) % 4 != 0:
                    continue
                prev = beat_chroma[i - 4:i].mean(axis=0)
                nxt = beat_chroma[i:i + 4].mean(axis=0)
                denom = (np.linalg.norm(prev) * np.linalg.norm(nxt)) + 1e-9
                changes += 1.0 - float(np.dot(prev, nxt) / denom)
                count += 1
            change = changes / max(count, 1)

            score = (kick_ratio - 1.0) * 0.5 + change
            if score > best_score:
                best_score = score
                best_offset = d

        # Phrase length: 8 bars (32 beats) is the standard 4/4 dance phrase.
        # Check whether 4-bar (16) vs 8-bar (32) harmonic repetition fits better.
        phrase = 32
        if n > 80:
            def bar_similarity(lag_beats):
                if n <= lag_beats + 8:
                    return 0.0
                vals = []
                for i in range(0, n - lag_beats):
                    vals.append(float(np.dot(beat_chroma[i], beat_chroma[i + lag_beats])))
                return float(np.mean(vals))

            sim16 = bar_similarity(16)
            sim32 = bar_similarity(32)
            if sim16 > sim32 + 0.05:
                phrase = 16

        return int(best_offset), int(phrase)

    @staticmethod
    def _kick_flux(y: np.ndarray, sr: int, hop: int = 256):
        """Low-band (30-150 Hz) positive spectral flux: kick-drum onsets."""
        S = np.abs(librosa.stft(y, n_fft=2048, hop_length=hop))
        freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
        low = S[(freqs >= 30) & (freqs <= 150)].sum(axis=0)
        flux = np.diff(low, prepend=low[0])
        flux[flux < 0] = 0
        return flux, sr / float(hop)

    @staticmethod
    def _kick_phase_frac(flux: np.ndarray, fps: float, beats: np.ndarray,
                         period: float, bins: int = 100, win_s: float = 0.02):
        """Fraction of a beat (in [-0.5, 0.5)) where kick energy peaks
        relative to the given beat grid.

        Returns (fraction, contrast). ``contrast`` is how much the peak
        exceeds the median across the beat; low values mean no distinct kick.
        """
        if flux.size == 0 or beats.size == 0 or period <= 0:
            return 0.0, 0.0

        win = max(1, int(round(win_s * fps)))
        shifted = [flux]
        for s in range(1, win + 1):
            shifted.append(np.roll(flux, s))
            shifted.append(np.roll(flux, -s))
        mx = np.maximum.reduce(shifted)

        scores = np.zeros(bins)
        max_idx = mx.size - 1
        for k in range(bins):
            frac = k / float(bins)
            idx = np.clip(((beats + frac * period) * fps).astype(int), 0, max_idx)
            scores[k] = float(mx[idx].mean())

        k0 = int(np.argmax(scores))
        idxs = [(k0 + i) % bins for i in range(-3, 4)]
        w = scores[idxs] - scores.min()
        fracs = np.array([i / float(bins) for i in idxs])
        ang = 2.0 * np.pi * fracs
        mean_ang = np.arctan2((w * np.sin(ang)).sum(), (w * np.cos(ang)).sum())
        peak = (mean_ang % (2.0 * np.pi)) / (2.0 * np.pi)
        peak_frac = ((peak + 0.5) % 1.0) - 0.5
        contrast = float(scores.max() / (np.median(scores) + 1e-9))
        return float(peak_frac), contrast

    @staticmethod
    def _robust_grid_period(grid: list, window: int = 16, step: int = 4):
        """Robust average beat duration = median of windowed regression slopes.

        Taking the median rejects sections where the beat tracker lost lock,
        while averaging over a window removes per-beat quantization jitter.
        """
        arr = np.asarray(grid, dtype=np.float64)
        n = arr.size
        if n < 8:
            return None

        slopes = []
        for i in range(0, n, step):
            a = max(0, i - window)
            b = min(n - 1, i + window)
            xs = np.arange(a, b + 1, dtype=np.float64)
            ys = arr[a:b + 1]
            m = xs.size
            denom = m * float(np.dot(xs, xs)) - float(xs.sum()) ** 2
            if denom:
                slope = (m * float(np.dot(xs, ys)) - float(xs.sum()) * float(ys.sum())) / denom
                if slope > 0.05:
                    slopes.append(slope)

        if not slopes:
            return None
        return float(np.median(slopes))

    @staticmethod
    def _robust_phase(beats: list, period: float, tol: float = 0.03):
        """Find the phase (seconds in [0, period)) shared by the most beats.

        Returns (phase, inlier_ratio). Beats are scored by how many fall
        within ``tol`` seconds of the candidate metronome pulse.
        """
        arr = np.asarray(beats, dtype=np.float64)
        if arr.size == 0 or period <= 0:
            return 0.0, 0.0

        phases = np.sort(arr % period)
        n = phases.size
        doubled = np.concatenate([phases, phases + period])

        best_count = 0
        best_phase = float(phases[0])
        j = 0
        for i in range(n):
            if j < i:
                j = i
            while j + 1 < i + n and doubled[j + 1] - doubled[i] <= 2.0 * tol:
                j += 1
            count = j - i + 1
            if count > best_count:
                best_count = count
                best_phase = float(doubled[i])

        # Refine using the circular mean of the inliers
        diff = (arr - best_phase + period / 2.0) % period - period / 2.0
        inliers = arr[np.abs(diff) <= tol]
        if inliers.size:
            angles = 2.0 * np.pi * (inliers % period) / period
            mean_angle = np.arctan2(np.sin(angles).mean(), np.cos(angles).mean())
            best_phase = (mean_angle % (2.0 * np.pi)) / (2.0 * np.pi) * period

        best_phase = float(best_phase % period)
        return best_phase, best_count / float(n)

    @classmethod
    def _fit_uniform_grid(cls, grid: list, duration: float):
        """Fit a uniform (metronome) grid to detected beats.

        Returns (grid, period, phase, inlier_ratio) or None if no usable
        period can be determined.
        """
        period = cls._robust_grid_period(grid)
        if not period:
            return None
        phase, inlier_ratio = cls._robust_phase(grid, period)

        if duration <= 0:
            duration = float(grid[-1]) if grid else 0.0

        beats = []
        t = phase
        while t < duration and len(beats) < 6000:
            beats.append(round(float(t), 4))
            t += period
        if not beats:
            return None
        return beats, period, phase, inlier_ratio

    @staticmethod
    def _build_beat_grid(beat_sec: list, anchor: float, bpm: float,
                         duration: float) -> list:
        """Build a full, onset-aligned beat grid in seconds.

        The grid keeps the actual (possibly non-uniform) spacing of detected
        beats so tempo changes are preserved — i.e. a flexible beatgrid. If
        the beat tracker found nothing, a constant grid is synthesised from
        BPM/anchor over the track duration.
        """
        if bpm <= 0:
            return []

        period = 60.0 / bpm
        grid = []

        if beat_sec:
            arr = np.array(beat_sec, dtype=np.float64)
            # Shift detected beats so their phase matches the onset anchor
            angles = 2.0 * np.pi * arr / period
            beat_phase = (np.arctan2(np.sin(angles).mean(),
                                     np.cos(angles).mean()) % (2.0 * np.pi))
            beat_phase = beat_phase / (2.0 * np.pi) * period
            delta = anchor - beat_phase
            while delta > period / 2.0:
                delta -= period
            while delta < -period / 2.0:
                delta += period
            shifted = arr + delta
            last = -1e9
            for t in shifted:
                if t < 0 or t <= last + 0.05:
                    continue
                grid.append(round(float(t), 4))
                last = t

        if not grid and duration > 0:
            t = anchor
            while t < duration and len(grid) < 6000:
                if t >= 0:
                    grid.append(round(float(t), 4))
                t += period

        return grid[:6000]

    @staticmethod
    def _is_tempo_variable(beat_sec: list) -> bool:
        """Heuristic: does the local tempo drift/change across the track?"""
        if len(beat_sec) < 16:
            return False
        diffs = np.diff(np.array(beat_sec, dtype=np.float64))
        diffs = diffs[diffs > 0.05]
        if diffs.size < 8:
            return False
        third = max(1, diffs.size // 3)
        first = float(np.median(diffs[:third]))
        last = float(np.median(diffs[-third:]))
        denom = max(first, last)
        return denom > 0 and abs(first - last) / denom > 0.03

    @staticmethod
    def _compute_beat_anchor(y: np.ndarray, sr: int, bpm: float,
                             hop_length: int = HOP_LENGTH,
                             steps: int = 200) -> float:
        """Find the beat-grid phase (seconds in [0, period)) that best aligns
        to real onset energy.

        librosa's beat tracker can lock onto an off-beat for some tracks, so
        the detected beat times' phase is unreliable across two different
        songs. Correlating a pulse train with the onset envelope ties the grid
        to the actual kicks/transients, which is what beat-matching needs.
        """
        if bpm <= 0 or y.size < 4:
            return 0.0

        env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop_length)
        if env.size < 4:
            return 0.0

        period_frames = (60.0 / bpm) * sr / hop_length
        best_score = -1.0
        best_phase = 0.0

        for k in range(steps):
            phase = (k / float(steps)) * period_frames
            idx = np.arange(phase, env.size - 1, period_frames)
            i0 = idx.astype(int)
            frac = idx - i0
            values = env[i0] * (1.0 - frac) + env[i0 + 1] * frac
            score = float(np.sum(values))
            if score > best_score:
                best_score = score
                best_phase = phase

        return round(best_phase * hop_length / float(sr), 4)

    @staticmethod
    def _compute_waveform(y: np.ndarray, bins: int = 240) -> list:
        """Downsample a signal into normalised peak values for waveform drawing."""
        if y.size == 0:
            return []
        edges = np.linspace(0, y.size, bins + 1, dtype=int)
        peaks = []
        for i in range(bins):
            a = edges[i]
            b = max(edges[i + 1], a + 1)
            seg = np.abs(y[a:b])
            peaks.append(float(seg.max()) if seg.size else 0.0)
        peak_max = max(peaks) or 1.0
        return [round(p / peak_max, 3) for p in peaks]

    def _detect_key(self, chroma: np.ndarray) -> Tuple[str, float]:
        """Detect musical key using chroma profiles."""
        key_names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
        major_profile = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 3.52, 3.09, 3.33, 2.52, 4.19]
        minor_profile = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.37, 3.53]

        chroma_avg = np.mean(chroma, axis=1)
        chroma_avg /= np.sum(chroma_avg) + 1e-10

        best_key = 0
        best_score = -1
        best_type = 'major'

        for i in range(12):
            rotated_major = np.roll(major_profile, i)
            score_major = np.dot(chroma_avg, rotated_major)
            rotated_minor = np.roll(minor_profile, i)
            score_minor = np.dot(chroma_avg, rotated_minor)

            if score_major > best_score:
                best_score = score_major
                best_key = i
                best_type = 'major'
            if score_minor > best_score:
                best_score = score_minor
                best_key = i
                best_type = 'minor'

        suffix = '' if best_type == 'major' else 'm'
        return f"{key_names[best_key]}{suffix}", float(best_score)

    def normalize_volume(self, audio: AudioSegment, target_db: float = -20.0) -> AudioSegment:
        """Normalize audio to target volume level."""
        current_dBFS = audio.dBFS
        change = target_db - current_dBFS
        return audio.apply_gain(change)

    @staticmethod
    def _bpm_from_onset(onset_env: np.ndarray, sr: int,
                        hop_length: int = HOP_LENGTH,
                        bpm_min: float = 60.0, bpm_max: float = 200.0) -> float:
        """Estimate BPM from an onset-strength envelope via autocorrelation.

        Autocorrelation peaks at the beat period; parabolic interpolation
        gives sub-frame precision, avoiding the ~1% tempo error that causes
        beat-matched tracks to drift apart over time.
        """
        if onset_env.size < 4 or float(np.max(onset_env)) <= 0:
            return 0.0

        ac = librosa.autocorrelate(onset_env.astype(np.float64),
                                   max_size=onset_env.size)
        fps = sr / float(hop_length)
        min_lag = max(1, int(np.floor(fps * 60.0 / bpm_max)))
        max_lag = min(int(np.ceil(fps * 60.0 / bpm_min)), ac.size - 2)
        if max_lag <= min_lag:
            return 0.0

        seg = ac[min_lag:max_lag + 1]
        max_val = float(np.max(seg))
        if max_val <= 0:
            return 0.0

        # Autocorrelation has peaks at every multiple of the beat period, and
        # windowing can make multiples slightly taller than the fundamental.
        # Take the first local maximum that is strong relative to the global
        # max so we lock onto the true beat period, not a half-time octave.
        threshold = 0.8 * max_val
        peak = None
        for i in range(1, seg.size - 1):
            if seg[i] >= seg[i - 1] and seg[i] >= seg[i + 1] and seg[i] >= threshold:
                peak = i + min_lag
                break
        if peak is None:
            peak = int(np.argmax(seg)) + min_lag

        if 0 < peak < ac.size - 1:
            y0, y1, y2 = ac[peak - 1], ac[peak], ac[peak + 1]
            denom = y0 - 2.0 * y1 + y2
            delta = 0.5 * (y0 - y2) / denom if denom != 0 else 0.0
        else:
            delta = 0.0

        lag = peak + delta
        if lag <= 0:
            return 0.0
        return float(60.0 * fps / lag)

    def estimate_bpm_signal(self, y: np.ndarray, sr: int) -> float:
        """Estimate BPM from a mono float signal."""
        onset_env = librosa.onset.onset_strength(y=y, sr=sr,
                                                 hop_length=HOP_LENGTH)
        return self._bpm_from_onset(onset_env, sr, HOP_LENGTH)

    def estimate_bpm(self, audio: AudioSegment) -> float:
        """Estimate BPM from an AudioSegment."""
        y = self._to_mono_float(audio)
        if y.size == 0:
            return 0.0
        return self.estimate_bpm_signal(y, audio.frame_rate)

    def find_beat_offset(self, base: AudioSegment, overlay: AudioSegment,
                         max_beats: float = 2.0,
                         hop_length: int = HOP_LENGTH) -> float:
        """Find the placement offset (seconds) that aligns overlay onsets to base.

        Cross-correlates the two onset-strength envelopes over a bounded lag
        window of +/- ``max_beats`` beats, returning the shift that best
        phase-aligns the overlay's beat grid with the base's.
        """
        if len(base) == 0 or len(overlay) == 0:
            return 0.0

        sr = base.frame_rate
        env_b = librosa.onset.onset_strength(
            y=self._to_mono_float(base), sr=sr, hop_length=hop_length)
        env_o = librosa.onset.onset_strength(
            y=self._to_mono_float(overlay), sr=sr, hop_length=hop_length)

        # Limit to 60 s so tiny tempo errors don't smear the correlation peak
        max_frames = int(60.0 * sr / hop_length)
        env_b = env_b[:max_frames]
        env_o = env_o[:max_frames]
        n = min(env_b.size, env_o.size)
        if n < 4:
            return 0.0

        env_b = env_b[:n].astype(np.float64)
        env_o = env_o[:n].astype(np.float64)

        bpm = self.estimate_bpm(base)
        period_frames = (60.0 / bpm) * sr / hop_length if bpm > 0 else 60.0
        max_lag = int(round(max_beats * period_frames))
        max_lag = max(1, min(max_lag, n - 1))

        best_lag = 0
        best_score = -np.inf
        for lag in range(-max_lag, max_lag + 1):
            if lag >= 0:
                overlap = n - lag
                score = float(np.dot(env_b[lag:], env_o[:overlap]))
            else:
                overlap = n + lag
                score = float(np.dot(env_b[:overlap], env_o[-lag:]))
            score /= max(overlap, 1)
            if score > best_score:
                best_score = score
                best_lag = lag

        return best_lag * hop_length / float(sr)

    def _to_mono_float(self, audio: AudioSegment) -> np.ndarray:
        samples = np.array(audio.get_array_of_samples(), dtype=np.float32)
        if audio.channels > 1:
            samples = samples.reshape(-1, audio.channels).mean(axis=1)
        max_val = float(2 ** (8 * audio.sample_width - 1))
        return samples / max_val

    def beat_times(self, audio: AudioSegment) -> List[float]:
        """Return beat timestamps in seconds for an AudioSegment."""
        samples = self._to_mono_float(audio)
        if samples.size == 0:
            return []
        _, beats = librosa.beat.beat_track(y=samples, sr=audio.frame_rate)
        return librosa.frames_to_time(beats, sr=audio.frame_rate).tolist()

    def detect_beats(self, audio: AudioSegment) -> List[float]:
        """Return list of beat timestamps in seconds."""
        return self.beat_times(audio)

    def export_audio(self, audio: AudioSegment, output_path: str, format: str = None):
        """Export AudioSegment to file, inferring the format from the extension.

        Writes through soundfile (supports WAV/FLAC/OGG/MP3 without ffmpeg).
        """
        if format is None:
            ext = os.path.splitext(output_path)[1].lstrip('.').lower()
            format = ext or 'mp3'

        max_val = float(2 ** (8 * audio.sample_width - 1))
        samples = np.array(audio.get_array_of_samples(), dtype=np.float64) / max_val
        if audio.channels > 1:
            samples = samples.reshape(-1, audio.channels)

        sf.write(output_path, samples, audio.frame_rate, format=format.upper())
