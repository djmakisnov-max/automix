from flask_socketio import emit


def setup_socket_events(socketio):
    """Register WebSocket event handlers."""

    @socketio.on('connect')
    def handle_connect():
        emit('status', {'message': 'Connected to Automix'})

    @socketio.on('disconnect')
    def handle_disconnect():
        pass

    @socketio.on('play')
    def handle_play(data=None):
        emit('playback_update', {'is_playing': True})

    @socketio.on('pause')
    def handle_pause(data=None):
        emit('playback_update', {'is_playing': False})

    @socketio.on('track_progress')
    def handle_progress(data):
        emit('progress_update', {
            'track_id': data.get('track_id'),
            'position': data.get('position'),
            'duration': data.get('duration')
        })
