from flask import Blueprint, request, jsonify
from automix.services.audio_processor import AudioProcessor
from automix.routes.tracks import tracks_store, track_queue

playback_bp = Blueprint('playback', __name__, url_prefix='/api/playback')

processor = AudioProcessor()

# Playback state
playback_state = {
    'is_playing': False,
    'current_track_id': None,
    'current_track_index': 0,
    'queue': []
}


@playback_bp.route('/state', methods=['GET'])
def get_state():
    """Get current playback state."""
    return jsonify(playback_state)


@playback_bp.route('/play', methods=['POST'])
def play():
    """Start playback."""
    data = request.get_json() or {}
    track_id = data.get('track_id')
    start_from_queue = data.get('from_queue', False)

    if start_from_queue and track_queue:
        playback_state['queue'] = track_queue.copy()
        playback_state['current_track_index'] = data.get('index', 0)
        playback_state['current_track_id'] = track_queue[playback_state['current_track_index']]
    elif track_id and track_id in tracks_store:
        playback_state['current_track_id'] = track_id
    else:
        return jsonify({'error': 'Track not found'}), 404

    playback_state['is_playing'] = True
    return jsonify(playback_state)


@playback_bp.route('/pause', methods=['POST'])
def pause():
    """Pause playback."""
    playback_state['is_playing'] = False
    return jsonify(playback_state)


@playback_bp.route('/stop', methods=['POST'])
def stop():
    """Stop playback."""
    playback_state['is_playing'] = False
    playback_state['current_track_id'] = None
    return jsonify(playback_state)


@playback_bp.route('/next', methods=['POST'])
def next_track():
    """Skip to next track in queue."""
    if not playback_state['queue']:
        return jsonify({'error': 'No queue'}), 400

    queue = playback_state['queue']
    current_idx = playback_state['current_track_index']
    next_idx = (current_idx + 1) % len(queue)

    playback_state['current_track_index'] = next_idx
    playback_state['current_track_id'] = queue[next_idx]
    return jsonify(playback_state)


@playback_bp.route('/previous', methods=['POST'])
def previous_track():
    """Skip to previous track in queue."""
    if not playback_state['queue']:
        return jsonify({'error': 'No queue'}), 400

    queue = playback_state['queue']
    current_idx = playback_state['current_track_index']
    prev_idx = (current_idx - 1) % len(queue)

    playback_state['current_track_index'] = prev_idx
    playback_state['current_track_id'] = queue[prev_idx]
    return jsonify(playback_state)


@playback_bp.route('/queue', methods=['GET'])
def get_playback_queue():
    """Get tracks in the playback queue with details."""
    queue_ids = playback_state['queue']
    tracks = []
    for tid in queue_ids:
        if tid in tracks_store:
            track_data = tracks_store[tid].to_dict()
            track_data['is_current'] = (tid == playback_state.get('current_track_id'))
            tracks.append(track_data)
    return jsonify(tracks)
