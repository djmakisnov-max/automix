import numpy as np
from pydub import AudioSegment
from typing import Tuple
from automix.services.audio_processor import AudioProcessor


class CrossfadeEngine:
    def __init__(self, processor: AudioProcessor = None):
        self.processor = processor or AudioProcessor()

    def create_crossfade(self, audio_a: AudioSegment, audio_b: AudioSegment,
                         crossfade_duration: float = 8.0) -> AudioSegment:
        """Create a crossfade mix between two audio segments.

        Args:
            audio_a: First track (will fade out)
            audio_b: Second track (will fade in)
            crossfade_duration: Duration of overlap in seconds

        Returns:
            Mixed AudioSegment with crossfade applied
        """
        # Convert to same format
        audio_a = audio_a.set_frame_rate(44100).set_channels(2)
        audio_b = audio_b.set_frame_rate(44100).set_channels(2)

        # Ensure crossfade duration doesn't exceed shorter track
        max_crossfade = min(len(audio_a), len(audio_b)) / 1000.0  # pydub uses ms
        crossfade_ms = min(int(crossfade_duration * 1000), int(max_crossfade * 1000))

        # Create crossfade using pydub's built-in method
        a_start = len(audio_a) - crossfade_ms
        a_segment = audio_a[a_start:]
        b_segment = audio_b[:crossfade_ms]

        # Apply crossfade to the overlapping region
        crossfaded = a_segment.overlay(b_segment, position=0, loop=False)

        # Combine: start of A + crossfaded region + rest of B
        result = audio_a[:a_start] + crossfaded + audio_b[crossfade_ms:]

        return result

    def overlay_tracks(self, base: AudioSegment, overlay: AudioSegment,
                       position_seconds: float = 0.0,
                       overlay_gain_db: float = 0.0) -> AudioSegment:
        """Superimpose one track on top of another (simultaneous playback).

        Args:
            base: The underlying track.
            overlay: The track placed on top of it.
            position_seconds: Where (in seconds) the overlay starts on the base.
            overlay_gain_db: Gain applied to the overlay track in dB.

        Returns:
            Mixed AudioSegment. Length is the longer of the two, since the
            overlay may extend past the end of the base.
        """
        base = base.set_frame_rate(44100).set_channels(2)
        overlay = overlay.set_frame_rate(44100).set_channels(2)

        if overlay_gain_db:
            overlay = overlay.apply_gain(overlay_gain_db)

        position_ms = max(0, int(position_seconds * 1000))
        return base.overlay(overlay, position=position_ms)

    def create_linear_crossfade(self, audio_a: AudioSegment, audio_b: AudioSegment,
                                crossfade_duration: float = 8.0) -> AudioSegment:
        """Create a linear crossfade using numpy for more control."""
        # Convert to numpy arrays
        samples_a = np.array(audio_a.get_array_of_samples(), dtype=np.float64)
        samples_b = np.array(audio_b.get_array_of_samples(), dtype=np.float64)

        # Normalize to -1..1
        max_val = 2 ** (audio_a.sample_width * 8 - 1)
        samples_a /= max_val
        samples_b /= max_val

        # Determine crossfade samples
        sample_rate = audio_a.frame_rate
        fade_samples = int(crossfade_duration * sample_rate)

        # Ensure we have enough samples
        fade_samples = min(fade_samples, len(samples_a), len(samples_b))

        # Create fade curves
        fade_in = np.linspace(0, 1, fade_samples)
        fade_out = np.linspace(1, 0, fade_samples)

        # Apply fades
        samples_a[-fade_samples:] *= fade_out
        samples_b[:fade_samples] *= fade_in

        # Combine
        total_length = max(len(samples_a), len(samples_b))
        result = np.zeros(total_length)

        # Place A
        result[:len(samples_a)] += samples_a
        # Place B (starting where A fades out)
        b_start = len(samples_a) - fade_samples
        result[b_start:b_start + len(samples_b)] += samples_b

        # Normalize to prevent clipping
        max_sample = np.max(np.abs(result))
        if max_sample > 1.0:
            result /= max_sample

        # Convert back to AudioSegment
        max_int = 2 ** (audio_a.sample_width * 8 - 1)
        result_int = (result * max_int).astype(np.int16)

        return AudioSegment(
            result_int.tobytes(),
            frame_rate=audio_a.frame_rate,
            sample_width=audio_a.sample_width,
            channels=audio_a.channels
        )
