import numpy as np
from pydub import AudioSegment
from typing import List, Tuple
from automix.services.audio_processor import AudioProcessor


class BeatMatcher:
    def __init__(self, processor: AudioProcessor = None):
        self.processor = processor or AudioProcessor()

    def calculate_tempo_adjustment(self, source_bpm: float, target_bpm: float) -> float:
        """Calculate percentage tempo adjustment needed to match target BPM."""
        if source_bpm == 0:
            return 0.0
        return ((target_bpm - source_bpm) / source_bpm) * 100.0

    def adjust_tempo(self, audio: AudioSegment, adjustment_pct: float) -> AudioSegment:
        """Change tempo by percentage while preserving pitch.

        Uses a phase-vocoder time-stretch (librosa) rather than pydub's
        ``speedup`` (which also shifts pitch and was being undone by later
        frame-rate relabelling, causing the overlay to drift out of sync).
        """
        if abs(adjustment_pct) < 0.1:
            return audio

        playback_speed = 1 + adjustment_pct / 100.0
        return self.processor.time_stretch(audio, rate=playback_speed)

    def snap_to_beat(self, time_seconds: float, beats: List[float]) -> float:
        """Snap a time position to the nearest beat timestamp."""
        if not beats:
            return max(0.0, time_seconds)
        nearest = min(beats, key=lambda b: abs(b - time_seconds))
        return max(0.0, float(nearest))

    def sync_tempo(self, audio: AudioSegment, source_bpm: float,
                   target_bpm: float) -> Tuple[AudioSegment, float]:
        """Match a track's tempo to a target BPM.

        Returns the (possibly adjusted) AudioSegment and the percentage
        adjustment applied.
        """
        if not source_bpm or not target_bpm or source_bpm <= 0 or target_bpm <= 0:
            return audio, 0.0

        # Fold the tempo ratio into ~0.5..2.0 to guard against octave errors
        # in BPM detection (e.g. a track detected at 64 vs the same groove at
        # 128). Otherwise we'd try to stretch a track by ~90%.
        ratio = float(target_bpm) / float(source_bpm)
        while ratio >= 1.75:
            ratio /= 2.0
        while ratio <= 0.57:
            ratio *= 2.0

        pct = (ratio - 1.0) * 100.0
        if abs(pct) < 0.1:
            return audio, 0.0
        return self.adjust_tempo(audio, pct), pct

    def align_beats(self, source_beats: List[float], target_beats: List[float],
                    source_duration: float, target_duration: float) -> List[Tuple[float, float]]:
        """Align beats between two tracks, returning (source_time, target_time) pairs."""
        aligned = []
        source_beats = np.array(source_beats)
        target_beats = np.array(target_beats)

        if source_duration > 0 and target_duration > 0:
            source_norm = source_beats / source_duration
            target_norm = target_beats / target_duration

            for s_norm in source_norm:
                closest_idx = np.argmin(np.abs(target_norm - s_norm))
                aligned.append((s_norm * source_duration, target_norm[closest_idx] * target_duration))

        return aligned

    def find_transition_point(self, track_a_beats: List[float], track_b_beats: List[float],
                              crossfade_duration: float) -> Tuple[float, float]:
        """Find optimal transition points for crossfade between two tracks.
        Returns (track_a_exit_time, track_b_entry_time)."""
        track_a_exit = max(track_a_beats[-1] - crossfade_duration, crossfade_duration)
        if len(track_b_beats) > 1:
            track_b_entry = min(track_b_beats[0], track_b_beats[1])
        else:
            track_b_entry = track_b_beats[0]
        return round(track_a_exit, 2), round(track_b_entry, 2)
