import os
from flask import Blueprint, request, jsonify, current_app
from automix.services.audio_processor import AudioProcessor
from automix.services.crossfade_engine import CrossfadeEngine
from automix.services.volume_normalizer import VolumeNormalizer
from automix.services.beat_matcher import BeatMatcher
from automix.routes.tracks import tracks_store, track_queue

mixer_bp = Blueprint('mixer', __name__, url_prefix='/api/mixer')

processor = AudioProcessor()
crossfade_engine = CrossfadeEngine()
volume_normalizer = VolumeNormalizer()
beat_matcher = BeatMatcher()


@mixer_bp.route('/normalize', methods=['POST'])
def normalize_tracks():
    """Normalize volume for all tracks in the queue."""
    track_ids = [tid for tid in track_queue if tid in tracks_store]
    if not track_ids:
        return jsonify({'error': 'No tracks to normalize'}), 400

    audio_segments = []
    for tid in track_ids:
        track = tracks_store[tid]
        audio = processor.load_audio(track.file_path)
        audio_segments.append(audio)

    normalized = volume_normalizer.normalize_playlist(audio_segments)

    # Save normalized versions next to the originals, keeping the extension
    for tid, audio in zip(track_ids, normalized):
        track = tracks_store[tid]
        base, ext = os.path.splitext(track.file_path)
        output_path = f"{base}_normalized{ext or '.mp3'}"
        processor.export_audio(audio, output_path)
        track.is_normalized = True
        track.file_path = output_path

    return jsonify({'message': 'Tracks normalized', 'count': len(normalized)})


@mixer_bp.route('/crossfade', methods=['POST'])
def apply_crossfade():
    """Apply crossfade between two tracks."""
    data = request.get_json()
    track_a_id = data.get('track_a')
    track_b_id = data.get('track_b')
    duration = data.get('duration', 8.0)

    if not track_a_id or not track_b_id:
        return jsonify({'error': 'Both track_a and track_b required'}), 400

    track_a = tracks_store.get(track_a_id)
    track_b = tracks_store.get(track_b_id)

    if not track_a or not track_b:
        return jsonify({'error': 'One or both tracks not found'}), 404

    audio_a = processor.load_audio(track_a.file_path)
    audio_b = processor.load_audio(track_b.file_path)

    result = crossfade_engine.create_crossfade(audio_a, audio_b, duration)

    filename = f"crossfade_{track_a_id}_{track_b_id}.mp3"
    output_path = os.path.join(current_app.config['OUTPUT_FOLDER'], filename)
    processor.export_audio(result, output_path)

    return jsonify({
        'message': 'Crossfade applied',
        'output': filename,
        'duration': len(result) / 1000.0
    })


@mixer_bp.route('/overlay', methods=['POST'])
def overlay_tracks():
    """Place one track on top of another (simultaneous playback).

    With ``auto`` (default true) the overlay track is DJ-fitted to the base
    track: tempo is beat-matched to the base BPM, its start is aligned to a
    beat grid, the placement position is snapped to a base beat, and the
    overlay level is gain-matched to the base loudness.
    """
    data = request.get_json() or {}
    base_id = data.get('base_track')
    overlay_id = data.get('overlay_track')
    auto = bool(data.get('auto', True))

    if not base_id or not overlay_id:
        return jsonify({'error': 'Both base_track and overlay_track required'}), 400

    base = tracks_store.get(base_id)
    overlay = tracks_store.get(overlay_id)
    if not base or not overlay:
        return jsonify({'error': 'One or both tracks not found'}), 404

    base_audio = processor.load_audio(base.file_path)
    overlay_audio = processor.load_audio(overlay.file_path)

    tempo_pct = 0.0
    base_bpm_value = base.bpm

    if auto:
        # 1. Tempo sync from accurate onset-autocorrelation BPM estimates
        #    (beat_track's tempo is biased and causes long-term drift).
        base_bpm = processor.estimate_bpm(base_audio) or base.bpm
        overlay_bpm = processor.estimate_bpm(overlay_audio) or overlay.bpm
        base_bpm_value = base_bpm
        overlay_audio, tempo_pct = beat_matcher.sync_tempo(
            overlay_audio, overlay_bpm, base_bpm
        )

        # 2. Phase alignment: cross-correlate onset envelopes to find the
        #    shift that lands the overlay's beats on the base's beat grid.
        position = processor.find_beat_offset(base_audio, overlay_audio)
        if position < 0:
            trim_ms = int(-position * 1000)
            if trim_ms < len(overlay_audio):
                overlay_audio = overlay_audio[trim_ms:]
            position = 0.0

        # 3. Level match: align the overlay's loudness to the base track
        gain_db = data.get('gain_db')
        if gain_db in (None, ''):
            try:
                gain_db = max(-24.0, min(12.0, base_audio.dBFS - overlay_audio.dBFS))
            except Exception:
                gain_db = 0.0
        else:
            gain_db = float(gain_db)
    else:
        position = float(data.get('position') or 0)
        gain_db = float(data.get('gain_db') or 0)

    position = float(position)
    gain_db = float(gain_db)

    result = crossfade_engine.overlay_tracks(
        base_audio, overlay_audio, position, gain_db
    )

    filename = f"overlay_{base_id}_{overlay_id}.mp3"
    output_path = os.path.join(current_app.config['OUTPUT_FOLDER'], filename)
    processor.export_audio(result, output_path)

    return jsonify({
        'message': 'Tracks overlaid',
        'output': filename,
        'duration': len(result) / 1000.0,
        'auto': auto,
        'position': round(position, 2),
        'gain_db': round(gain_db, 2),
        'tempo_adjustment_pct': round(tempo_pct, 2),
        'base_bpm': round(float(base_bpm_value), 2),
    })


@mixer_bp.route('/beat-match', methods=['POST'])
def beat_match_tracks():
    """Calculate beat matching adjustments for tracks in the queue."""
    track_ids = [tid for tid in track_queue if tid in tracks_store]
    if len(track_ids) < 2:
        return jsonify({'error': 'At least 2 tracks required'}), 400

    # Use first track as reference
    ref_track = tracks_store[track_ids[0]]
    ref_bpm = ref_track.bpm

    adjustments = {}
    for tid in track_ids[1:]:
        track = tracks_store[tid]
        adjustment = beat_matcher.calculate_tempo_adjustment(track.bpm, ref_bpm)
        track.tempo_adjustment = adjustment
        track.is_beat_matched = True
        adjustments[tid] = {
            'original_bpm': track.bpm,
            'target_bpm': ref_bpm,
            'adjustment_pct': round(adjustment, 2)
        }

    return jsonify({
        'reference_bpm': ref_bpm,
        'adjustments': adjustments
    })


@mixer_bp.route('/mix', methods=['POST'])
def mix_all_tracks():
    """Mix all tracks in the queue with crossfades."""
    if len(track_queue) < 2:
        return jsonify({'error': 'At least 2 tracks required'}), 400

    audio_segments = []
    for tid in track_queue:
        track = tracks_store[tid]
        audio = processor.load_audio(track.file_path)
        audio_segments.append(audio)

    # Apply beat matching tempo adjustments
    for i, tid in enumerate(track_queue):
        track = tracks_store[tid]
        if track.tempo_adjustment != 0:
            audio_segments[i] = beat_matcher.adjust_tempo(
                audio_segments[i], track.tempo_adjustment
            )

    # Sequential crossfade mixing
    result = audio_segments[0]
    for i in range(1, len(audio_segments)):
        result = crossfade_engine.create_crossfade(
            result, audio_segments[i],
            crossfade_duration=8.0
        )

    filename = f"mix_{len(track_queue)}_tracks.mp3"
    output_path = os.path.join(current_app.config['OUTPUT_FOLDER'], filename)
    processor.export_audio(result, output_path)

    return jsonify({
        'message': 'All tracks mixed successfully',
        'output': filename,
        'duration': len(result) / 1000.0,
        'track_count': len(track_queue)
    })
