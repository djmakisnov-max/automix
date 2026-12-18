import numpy as np
from pydub import AudioSegment
from typing import List
from automix.services.audio_processor import AudioProcessor


class VolumeNormalizer:
    def __init__(self, processor: AudioProcessor = None, target_db: float = -20.0):
        self.processor = processor or AudioProcessor()
        self.target_db = target_db

    def normalize_single(self, audio: AudioSegment) -> AudioSegment:
        """Normalize a single track to target volume."""
        return self.processor.normalize_volume(audio, self.target_db)

    def normalize_playlist(self, tracks: List[AudioSegment]) -> List[AudioSegment]:
        """Normalize multiple tracks to the same perceived volume level.

        Uses each segment's RMS-based dBFS directly, avoiding temp-file
        re-encoding (which previously produced dangling temp paths for
        librosa to read).
        """
        if not tracks:
            return []

        levels = [track.dBFS if len(track) else float('inf') for track in tracks]
        valid = [lvl for lvl in levels if lvl not in (float('inf'), float('-inf'))]

        if not valid:
            return list(tracks)

        median_db = float(np.median(valid))

        normalized = []
        for track, level in zip(tracks, levels):
            if level in (float('inf'), float('-inf')):
                # Silent or empty segments cannot be meaningfully normalized
                normalized.append(track)
                continue
            normalized.append(track.apply_gain(median_db - level))

        return normalized
