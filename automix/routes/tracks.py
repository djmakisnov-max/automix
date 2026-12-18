import os
import uuid
from flask import Blueprint, request, jsonify, current_app, send_file
from werkzeug.utils import secure_filename
from automix.models.track import Track
from automix.services.audio_processor import AudioProcessor

tracks_bp = Blueprint('tracks', __name__, url_prefix='/api/tracks')

# In-memory track store (use database in production)
tracks_store = {}
track_queue = []  # Ordered list of track IDs

processor = AudioProcessor()


def allowed_file(filename):
    return '.' in filename and \
           filename.rsplit('.', 1)[1].lower() in current_app.config['ALLOWED_EXTENSIONS']


@tracks_bp.route('/', methods=['GET'])
def get_tracks():
    """Get all tracks."""
    return jsonify([t.to_dict() for t in tracks_store.values()])


@tracks_bp.route('/queue', methods=['GET'])
def get_queue():
    """Get the current playback queue."""
    queue_tracks = [tracks_store[tid].to_dict() for tid in track_queue if tid in tracks_store]
    return jsonify(queue_tracks)


@tracks_bp.route('/upload', methods=['POST'])
def upload_track():
    """Upload a new audio file."""
    if 'file' not in request.files:
        return jsonify({'error': 'No file provided'}), 400

    file = request.files['file']
    if file.filename == '':
        return jsonify({'error': 'No file selected'}), 400

    if not allowed_file(file.filename):
        return jsonify({'error': 'File type not allowed'}), 400

    # Save file
    filename = secure_filename(file.filename)
    unique_id = str(uuid.uuid4())
    saved_name = f"{unique_id}_{filename}"
    file_path = os.path.join(current_app.config['UPLOAD_FOLDER'], saved_name)
    file.save(file_path)

    # Analyze track
    analysis = processor.analyze_track(file_path)

    # Create track record
    track = Track(
        filename=saved_name,
        original_filename=filename,
        file_path=file_path,
        duration=analysis['duration'],
        bpm=analysis['bpm'],
        key=analysis['key'],
        volume_db=analysis['volume_db'],
        sample_rate=analysis['sample_rate'],
        beat_times=analysis.get('beat_times', []),
        beat_anchor=analysis.get('beat_anchor', 0.0),
        waveform=analysis.get('waveform', []),
        beat_grid=list(analysis.get('beat_grid', [])),
        auto_beat_grid=list(analysis.get('beat_grid', [])),
        tempo_variable=bool(analysis.get('tempo_variable', False)),
        lufs=float(analysis.get('lufs', 0.0)),
        downbeat_offset=int(analysis.get('downbeat_offset', 0)),
        phrase_beats=int(analysis.get('phrase_beats', 32))
    )

    tracks_store[track.id] = track

    # Add to queue
    track_queue.append(track.id)

    return jsonify(track.to_dict()), 201


@tracks_bp.route('/<track_id>', methods=['GET'])
def get_track(track_id):
    """Get a single track."""
    track = tracks_store.get(track_id)
    if not track:
        return jsonify({'error': 'Track not found'}), 404
    return jsonify(track.to_dict())


@tracks_bp.route('/<track_id>/audio', methods=['GET'])
def stream_track(track_id):
    """Stream a track's audio file for in-browser playback."""
    track = tracks_store.get(track_id)
    if not track or not os.path.exists(track.file_path):
        return jsonify({'error': 'Track not found'}), 404
    return send_file(track.file_path, conditional=True)


@tracks_bp.route('/<track_id>/grid', methods=['POST'])
def edit_grid(track_id):
    """Edit a track's beatgrid (flexible grid editing)."""
    track = tracks_store.get(track_id)
    if not track:
        return jsonify({'error': 'Track not found'}), 404

    data = request.get_json() or {}
    action = data.get('action')

    if action == 'reset':
        track.beat_grid = list(track.auto_beat_grid)
        _recompute_grid_meta(track)
        return jsonify(track.to_dict())

    if not track.beat_grid:
        return jsonify({'error': 'Track has no beat grid'}), 400

    if action == 'shift':
        delta = float(data.get('value', 0) or 0)
        track.beat_grid = [round(t + delta, 4) for t in track.beat_grid]
    elif action == 'set_bpm':
        bpm = float(data.get('value', 0) or 0)
        if bpm <= 0:
            return jsonify({'error': 'BPM must be positive'}), 400
        old_bpm = track.bpm or 0
        if old_bpm > 0:
            factor = old_bpm / bpm  # new period / old period
            origin = track.beat_grid[0]
            track.beat_grid = [round(origin + (t - origin) * factor, 4)
                               for t in track.beat_grid]
        track.bpm = round(bpm, 2)
    elif action == 'set_anchor':
        target = float(data.get('value', 0) or 0)
        nearest = min(track.beat_grid, key=lambda t: abs(t - target))
        delta = target - nearest
        track.beat_grid = [round(t + delta, 4) for t in track.beat_grid]
    elif action == 'set_grid':
        raw = data.get('value') or []
        try:
            beats = sorted(round(float(x), 4) for x in raw)
        except (TypeError, ValueError):
            return jsonify({'error': 'Invalid grid'}), 400
        beats = [b for b in beats if b >= 0]
        if len(beats) < 2:
            return jsonify({'error': 'Need at least 2 beats'}), 400
        track.beat_grid = beats
        _recompute_grid_meta(track)
        return jsonify(track.to_dict())
    else:
        return jsonify({'error': 'Unknown action'}), 400

    track.beat_times = track.beat_grid[:50]
    if track.bpm and track.bpm > 0 and track.beat_grid:
        period = 60.0 / track.bpm
        track.beat_anchor = round(track.beat_grid[0] % period, 4)

    return jsonify(track.to_dict())


def _recompute_grid_meta(track):
    if not track.beat_grid:
        return
    track.beat_times = track.beat_grid[:50]
    diffs = sorted(
        track.beat_grid[i] - track.beat_grid[i - 1]
        for i in range(1, len(track.beat_grid))
        if track.beat_grid[i] - track.beat_grid[i - 1] > 0.05
    )
    if diffs:
        median = diffs[len(diffs) // 2]
        if median > 0:
            track.bpm = round(60.0 / median, 2)
    if track.bpm and track.bpm > 0:
        period = 60.0 / track.bpm
        track.beat_anchor = round(track.beat_grid[0] % period, 4)


@tracks_bp.route('/<track_id>', methods=['DELETE'])
def delete_track(track_id):
    """Remove a track from the queue."""
    track = tracks_store.get(track_id)
    if not track:
        return jsonify({'error': 'Track not found'}), 404

    # Remove from queue
    if track_id in track_queue:
        track_queue.remove(track_id)

    # Remove from store
    del tracks_store[track_id]

    # Optionally delete file
    if os.path.exists(track.file_path):
        os.remove(track.file_path)

    return jsonify({'message': 'Track deleted'}), 200


@tracks_bp.route('/queue/reorder', methods=['POST'])
def reorder_queue():
    """Reorder the playback queue."""
    data = request.get_json() or {}
    new_order = data.get('order', [])
    # Mutate in place so other modules holding a reference stay in sync
    track_queue[:] = [tid for tid in new_order if tid in tracks_store]
    return jsonify({'queue': track_queue})
