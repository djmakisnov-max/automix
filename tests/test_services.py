import numpy as np
import soundfile as sf
from pydub import AudioSegment

from automix.services.audio_processor import AudioProcessor
from automix.services.beat_matcher import BeatMatcher


def _wav(tmp_path, name, sr, duration=2.0, freq=440.0):
    t = np.linspace(0, duration, int(sr * duration), endpoint=False)
    data = (0.3 * np.sin(2 * np.pi * freq * t)).astype(np.float32)
    path = tmp_path / name
    sf.write(str(path), data, sr)
    return str(path)


def test_load_audio_resamples_48k_to_44k(tmp_path):
    path = _wav(tmp_path, 'a48.wav', 48000, duration=2.0)
    seg = AudioProcessor().load_audio(path)

    assert seg.frame_rate == 44100
    assert seg.channels == 2
    # Duration must be preserved (~2s), not sped up to ~1.84s
    assert abs(len(seg) - 2000) < 100


def test_time_stretch_changes_length_preserves_frame_rate(tmp_path):
    proc = AudioProcessor()
    seg = proc.load_audio(_wav(tmp_path, 'ts.wav', 44100, duration=2.0))

    fast = proc.time_stretch(seg, 1.25)
    assert fast.frame_rate == 44100
    assert fast.channels == 2
    # rate 1.25 -> ~80% length
    assert abs(len(fast) - len(seg) / 1.25) < 150


def test_time_stretch_noop_at_rate_one(tmp_path):
    proc = AudioProcessor()
    seg = proc.load_audio(_wav(tmp_path, 'id.wav', 44100, duration=1.0))
    assert len(proc.time_stretch(seg, 1.0)) == len(seg)


def test_adjust_tempo_shortens_without_shifting_frame_rate(tmp_path):
    proc = AudioProcessor()
    matcher = BeatMatcher(proc)
    seg = proc.load_audio(_wav(tmp_path, 'at.wav', 44100, duration=2.0))

    out = matcher.adjust_tempo(seg, 25.0)  # +25% faster
    assert len(out) < len(seg)
    assert out.frame_rate == 44100


def test_calculate_tempo_adjustment():
    matcher = BeatMatcher()
    # 120 -> 128 BPM is +6.67%
    assert round(matcher.calculate_tempo_adjustment(120.0, 128.0), 2) == 6.67
    assert matcher.calculate_tempo_adjustment(0.0, 120.0) == 0.0


def _click(bpm, duration=16.0, sr=44100, tone=1500.0):
    n = int(sr * duration)
    y = np.zeros(n, dtype=np.float32)
    click_len = int(0.02 * sr)
    tt = np.linspace(0, 0.02, click_len, endpoint=False)
    click = (0.8 * np.sin(2 * np.pi * tone * tt) * np.exp(-tt / 0.005)).astype(np.float32)
    interval = 60.0 / bpm
    t = 0.0
    while t < duration:
        i = int(t * sr)
        end = min(i + click_len, n)
        y[i:end] += click[:end - i]
        t += interval
    return y


def test_estimate_bpm_on_click_track(tmp_path):
    proc = AudioProcessor()
    path = tmp_path / 'c120.wav'
    sf.write(str(path), _click(120.0, 20.0), 44100)
    bpm = proc.estimate_bpm(proc.load_audio(str(path)))
    assert abs(bpm - 120.0) < 1.0, bpm


def test_estimate_bpm_not_half_time(tmp_path):
    proc = AudioProcessor()
    path = tmp_path / 'c128.wav'
    sf.write(str(path), _click(128.0, 20.0), 44100)
    bpm = proc.estimate_bpm(proc.load_audio(str(path)))
    # Must not lock onto the 64 BPM half-time octave
    assert 126.0 < bpm < 130.0, bpm


def test_find_beat_offset_aligned(tmp_path):
    proc = AudioProcessor()
    path = tmp_path / 'c.wav'
    sf.write(str(path), _click(120.0, 16.0), 44100)
    seg = proc.load_audio(str(path))
    offset = proc.find_beat_offset(seg, seg)
    assert abs(offset) < 0.05


def test_sync_tempo_octave_folding():
    matcher = BeatMatcher()
    seg = AudioSegment.silent(duration=2000, frame_rate=44100)
    # 64 vs 128 BPM is the same groove one octave apart -> no stretch
    out, pct = matcher.sync_tempo(seg, 64.0, 128.0)
    assert pct == 0.0
    assert out is seg


def test_compute_beat_anchor_on_click_track(tmp_path):
    proc = AudioProcessor()
    path = tmp_path / 'click_anchor.wav'
    sf.write(str(path), _click(120.0, 16.0), 44100)
    seg = proc.load_audio(str(path))
    bpm = proc.estimate_bpm(seg)
    period = 60.0 / bpm
    anchor = proc._compute_beat_anchor(proc._to_mono_float(seg), seg.frame_rate, bpm)

    # Clicks start at t=0 and repeat every period, so the phase anchor sits
    # at ~0 (or equivalently ~period after wrapping).
    assert 0.0 <= anchor < period
    assert min(anchor, period - anchor) < 0.05


def test_build_beat_grid_from_click_track(tmp_path):
    proc = AudioProcessor()
    path = tmp_path / 'grid_click.wav'
    sf.write(str(path), _click(120.0, 16.0), 44100)
    seg = proc.load_audio(str(path))
    bpm = proc.estimate_bpm(seg)
    beat_sec = proc.beat_times(seg)
    anchor = proc._compute_beat_anchor(proc._to_mono_float(seg), seg.frame_rate, bpm)
    grid = proc._build_beat_grid(beat_sec, anchor, bpm, len(seg) / 1000.0)

    assert len(grid) >= 20
    diffs = np.diff(np.array(grid))
    assert abs(60.0 / float(np.median(diffs)) - 120.0) < 2.0
    period = 60.0 / bpm
    first = grid[0] % period
    assert min(first, period - first) < 0.05


def test_tempo_variability_detection():
    steady = [i * 0.5 for i in range(40)]
    assert AudioProcessor._is_tempo_variable(steady) is False

    accel = []
    t = 0.0
    for i in range(40):
        accel.append(t)
        t += 0.5 if i < 20 else 0.4
    assert AudioProcessor._is_tempo_variable(accel) is True


def test_fit_uniform_grid_removes_jitter():
    # Detected beats with +/-10 ms jitter around a 0.5 s metronome
    grid = sorted(0.1 + i * 0.5 + (0.01 if i % 2 else -0.01) for i in range(64))
    result = AudioProcessor._fit_uniform_grid(grid, duration=32.0)
    assert result is not None
    beats, period, phase, inlier_ratio = result
    assert abs(period - 0.5) < 0.01
    assert inlier_ratio >= 0.5
    diffs = np.diff(np.array(beats))
    assert np.allclose(diffs, period, atol=1e-4)


def test_fit_uniform_grid_ignores_lost_lock_section():
    # First 20% of beats are mis-detected by +0.2 s; the rest are clean
    clean = [1.0 + i * 0.5 for i in range(80)]
    bad = [clean[i] + 0.2 for i in range(16)]
    grid = sorted(clean[16:] + bad)
    result = AudioProcessor._fit_uniform_grid(grid, duration=40.0)
    assert result is not None
    _beats, period, _phase, inlier_ratio = result
    assert abs(period - 0.5) < 0.01
    assert 0.5 <= inlier_ratio < 1.0


def test_kick_phase_frac_detects_kick_offset():
    sr = 44100
    duration = 20.0
    y = np.zeros(int(sr * duration), dtype=np.float32)
    kick_len = int(0.12 * sr)
    tt = np.linspace(0, 0.12, kick_len, endpoint=False)
    kick = (0.9 * np.sin(2 * np.pi * 60 * tt) * np.exp(-tt / 0.04)).astype(np.float32)

    period = 0.5  # 120 BPM
    offset = 0.1   # kick 0.1 s after the grid beat -> 0.2 of a beat
    t = offset
    while t < duration - 0.2:
        i = int(t * sr)
        end = min(i + kick_len, y.size)
        y[i:end] += kick[:end - i]
        t += period

    flux, fps = AudioProcessor._kick_flux(y, sr)
    beats = np.arange(0.0, duration - 0.5, period)
    frac, contrast = AudioProcessor._kick_phase_frac(flux, fps, beats, period)

    assert contrast > 1.5
    assert abs(frac - 0.2) < 0.06, frac


def test_compute_lufs_returns_negative_loudness():
    sr = 44100
    t = np.linspace(0, 2.0, sr * 2, endpoint=False)
    y = (0.1 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
    lufs = AudioProcessor._compute_lufs(y, sr)
    assert -40.0 < lufs < 0.0, lufs


def test_detect_downbeat_picks_strongest_kick():
    sr = 44100
    period = 0.5  # 120 BPM
    duration = 32.0
    y = np.zeros(int(sr * duration), dtype=np.float32)
    kick_len = int(0.12 * sr)
    tt = np.linspace(0, 0.12, kick_len, endpoint=False)
    base = np.sin(2 * np.pi * 60 * tt) * np.exp(-tt / 0.04)

    grid = []
    kick_index = 0
    t0 = 0.0
    while t0 < duration - period:
        grid.append(t0)
        # Downbeat every 4th beat starting at index 2 of the grid
        amp = 0.9 if (kick_index % 4) == 2 else 0.3
        i = int(t0 * sr)
        y[i:i + kick_len] += (amp * base).astype(np.float32)
        kick_index += 1
        t0 += period

    chroma = np.ones((12, int(duration * sr / 512))) * 0.1
    offset, phrase = AudioProcessor._detect_downbeat(y, sr, grid, period, chroma)
    assert offset == 2, offset
    assert phrase in (16, 32, 64)


def test_snap_to_beat():
    matcher = BeatMatcher()
    beats = [0.0, 0.5, 1.0, 1.5]
    assert matcher.snap_to_beat(0.6, beats) == 0.5
    assert matcher.snap_to_beat(2.0, beats) == 1.5
    assert matcher.snap_to_beat(1.2, []) == 1.2
