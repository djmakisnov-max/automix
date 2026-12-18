import io
import os

from automix.routes import tracks as tracks_module


def _upload(client, path, filename=None):
    with open(path, 'rb') as fh:
        data = {'file': (io.BytesIO(fh.read()), filename or os.path.basename(path))}
    return client.post('/api/tracks/upload', data=data,
                       content_type='multipart/form-data')


# ---------------------------------------------------------------- pages

def test_index_page(client):
    res = client.get('/')
    assert res.status_code == 200
    assert b'Automix' in res.data


# ---------------------------------------------------------------- tracks

def test_get_tracks_empty(client):
    res = client.get('/api/tracks/')
    assert res.status_code == 200
    assert res.get_json() == []


def test_upload_requires_file(client):
    res = client.post('/api/tracks/upload', data={})
    assert res.status_code == 400
    assert 'error' in res.get_json()


def test_upload_rejects_bad_extension(client):
    data = {'file': (io.BytesIO(b'not audio'), 'notes.txt')}
    res = client.post('/api/tracks/upload', data=data,
                      content_type='multipart/form-data')
    assert res.status_code == 400
    assert res.get_json()['error'] == 'File type not allowed'


def test_upload_valid_track(client, make_wav):
    res = _upload(client, make_wav('song.wav'))
    assert res.status_code == 201
    track = res.get_json()
    assert track['id'] in tracks_module.tracks_store
    assert track['original_filename'] == 'song.wav'
    assert track['duration'] > 0
    assert track['id'] in tracks_module.track_queue
    assert isinstance(track.get('beat_times'), list)
    assert isinstance(track.get('beat_anchor'), (int, float))
    assert isinstance(track.get('beat_grid'), list)
    assert isinstance(track.get('tempo_variable'), bool)
    assert 'auto_beat_grid' not in track
    assert isinstance(track.get('lufs'), (int, float))
    assert isinstance(track.get('downbeat_offset'), int)
    assert 0 <= track.get('downbeat_offset') < 4
    assert isinstance(track.get('phrase_beats'), int) and track['phrase_beats'] % 4 == 0
    waveform = track.get('waveform')
    assert isinstance(waveform, list) and len(waveform) > 0
    assert all(0.0 <= v <= 1.0 for v in waveform)

    listing = client.get('/api/tracks/').get_json()
    assert len(listing) == 1


def test_stream_track_audio(client, make_wav):
    track = _upload(client, make_wav('stream.wav')).get_json()
    res = client.get(f"/api/tracks/{track['id']}/audio")
    assert res.status_code == 200
    assert len(res.data) > 0


def test_stream_missing_track(client):
    res = client.get('/api/tracks/does-not-exist/audio')
    assert res.status_code == 404


def test_delete_track(client, make_wav):
    track = _upload(client, make_wav('gone.wav')).get_json()
    res = client.delete(f"/api/tracks/{track['id']}")
    assert res.status_code == 200
    assert track['id'] not in tracks_module.tracks_store
    assert track['id'] not in tracks_module.track_queue


def test_reorder_queue_mutates_in_place(client, make_wav):
    a = _upload(client, make_wav('a.wav')).get_json()
    b = _upload(client, make_wav('b.wav', freq=550.0)).get_json()

    res = client.post('/api/tracks/queue/reorder', json={'order': [b['id'], a['id']]})
    assert res.status_code == 200
    assert res.get_json()['queue'] == [b['id'], a['id']]

    # The module-level list must reflect the new order (reference stability)
    assert tracks_module.track_queue == [b['id'], a['id']]


# ---------------------------------------------------------------- beat grid

def test_grid_edit_actions(client, make_wav):
    track = _upload(client, make_wav('gridedit.wav')).get_json()
    tid = track['id']

    res = client.post(f'/api/tracks/{tid}/grid',
                      json={'action': 'set_grid', 'value': [0.0, 0.5, 1.0, 1.5]})
    assert res.status_code == 200
    body = res.get_json()
    assert body['beat_grid'] == [0.0, 0.5, 1.0, 1.5]
    assert abs(body['bpm'] - 120.0) < 0.01

    res = client.post(f'/api/tracks/{tid}/grid', json={'action': 'shift', 'value': 0.1})
    body = res.get_json()
    assert body['beat_grid'][0] == 0.1

    res = client.post(f'/api/tracks/{tid}/grid', json={'action': 'set_bpm', 'value': 60.0})
    body = res.get_json()
    assert body['bpm'] == 60.0
    # factor = old_bpm / new_bpm = 2
    assert abs(body['beat_grid'][1] - 1.1) < 0.001

    target = body['beat_grid'][1] + 0.05
    res = client.post(f'/api/tracks/{tid}/grid',
                      json={'action': 'set_anchor', 'value': target})
    body2 = res.get_json()
    assert min(abs(b - target) for b in body2['beat_grid']) < 1e-6

    res = client.post(f'/api/tracks/{tid}/grid', json={'action': 'reset'})
    assert res.status_code == 200


def test_grid_edit_errors(client, make_wav):
    track = _upload(client, make_wav('gerr.wav')).get_json()
    tid = track['id']

    client.post(f'/api/tracks/{tid}/grid',
                json={'action': 'set_grid', 'value': [0.0, 0.5, 1.0, 1.5]})

    assert client.post(f'/api/tracks/{tid}/grid',
                       json={'action': 'set_bpm', 'value': -5}).status_code == 400
    assert client.post(f'/api/tracks/{tid}/grid',
                       json={'action': 'bogus'}).status_code == 400
    assert client.post('/api/tracks/nope/grid',
                       json={'action': 'reset'}).status_code == 404


# ---------------------------------------------------------------- mixer

def test_normalize_requires_tracks(client):
    res = client.post('/api/mixer/normalize')
    assert res.status_code == 400


def test_beat_match_requires_two_tracks(client, make_wav):
    _upload(client, make_wav('one.wav'))
    res = client.post('/api/mixer/beat-match')
    assert res.status_code == 400


def test_beat_match_with_two_tracks(client, make_wav):
    _upload(client, make_wav('one.wav', freq=440.0))
    _upload(client, make_wav('two.wav', freq=660.0))

    res = client.post('/api/mixer/beat-match')
    assert res.status_code == 200
    body = res.get_json()
    assert 'reference_bpm' in body
    assert len(body['adjustments']) == 1


def test_normalize_two_tracks(client, make_wav):
    _upload(client, make_wav('n1.wav', freq=440.0))
    _upload(client, make_wav('n2.wav', freq=880.0))

    res = client.post('/api/mixer/normalize')
    assert res.status_code == 200
    assert res.get_json()['count'] == 2
    assert all(t.is_normalized for t in tracks_module.tracks_store.values())


def test_mix_requires_two_tracks(client, make_wav):
    _upload(client, make_wav('only.wav'))
    res = client.post('/api/mixer/mix')
    assert res.status_code == 400


def test_mix_two_tracks_produces_output(client, app, make_wav):
    _upload(client, make_wav('m1.wav', freq=440.0))
    _upload(client, make_wav('m2.wav', freq=550.0))

    res = client.post('/api/mixer/mix')
    assert res.status_code == 200
    filename = res.get_json()['output']
    assert os.path.exists(os.path.join(app.config['OUTPUT_FOLDER'], filename))


# ---------------------------------------------------------------- playback

def test_playback_state_default(client):
    res = client.get('/api/playback/state')
    assert res.status_code == 200
    assert res.get_json()['is_playing'] is False


def test_playback_play_pause_stop(client, make_wav):
    track = _upload(client, make_wav('pb.wav')).get_json()

    res = client.post('/api/playback/play', json={'track_id': track['id']})
    assert res.status_code == 200
    assert res.get_json()['is_playing'] is True

    assert client.post('/api/playback/pause').get_json()['is_playing'] is False

    stopped = client.post('/api/playback/stop').get_json()
    assert stopped['is_playing'] is False
    assert stopped['current_track_id'] is None


def test_playback_next_previous(client, make_wav):
    a = _upload(client, make_wav('p1.wav', freq=440.0)).get_json()
    b = _upload(client, make_wav('p2.wav', freq=660.0)).get_json()

    client.post('/api/playback/play', json={'from_queue': True, 'index': 0})
    assert client.get('/api/playback/state').get_json()['current_track_id'] == a['id']

    client.post('/api/playback/next')
    assert client.get('/api/playback/state').get_json()['current_track_id'] == b['id']

    client.post('/api/playback/previous')
    assert client.get('/api/playback/state').get_json()['current_track_id'] == a['id']


def test_playback_next_without_queue(client):
    res = client.post('/api/playback/next')
    assert res.status_code == 400


# ---------------------------------------------------------------- outputs

def test_download_output_file(client, app):
    os.makedirs(app.config['OUTPUT_FOLDER'], exist_ok=True)
    path = os.path.join(app.config['OUTPUT_FOLDER'], 'result.mp3')
    with open(path, 'wb') as fh:
        fh.write(b'ID3 fake mp3 bytes')

    res = client.get('/outputs/result.mp3')
    assert res.status_code == 200
    assert res.data == b'ID3 fake mp3 bytes'


# ---------------------------------------------------------------- overlay

def test_overlay_requires_both_tracks(client, make_wav):
    a = _upload(client, make_wav('o1.wav')).get_json()
    res = client.post('/api/mixer/overlay', json={'base_track': a['id']})
    assert res.status_code == 400


def test_overlay_unknown_track(client, make_wav):
    a = _upload(client, make_wav('o1.wav')).get_json()
    res = client.post('/api/mixer/overlay',
                      json={'base_track': a['id'], 'overlay_track': 'nope'})
    assert res.status_code == 404


def test_overlay_two_tracks_produces_output(client, app, make_wav):
    a = _upload(client, make_wav('oa.wav', freq=440.0)).get_json()
    b = _upload(client, make_wav('ob.wav', freq=660.0)).get_json()

    res = client.post('/api/mixer/overlay', json={
        'base_track': a['id'],
        'overlay_track': b['id'],
        'auto': False,
        'position': 0.5,
        'gain_db': -3,
    })
    assert res.status_code == 200
    body = res.get_json()
    assert body['output'] == f"overlay_{a['id']}_{b['id']}.mp3"
    assert body['duration'] >= 1.0
    assert body['auto'] is False
    assert os.path.exists(os.path.join(app.config['OUTPUT_FOLDER'], body['output']))


def test_overlay_auto_fit(client, app, make_wav):
    a = _upload(client, make_wav('auto_a.wav', freq=440.0)).get_json()
    b = _upload(client, make_wav('auto_b.wav', freq=660.0)).get_json()

    # Auto mode is the default; expects DJ-fit metadata and an output file
    res = client.post('/api/mixer/overlay', json={
        'base_track': a['id'],
        'overlay_track': b['id'],
    })
    assert res.status_code == 200
    body = res.get_json()
    assert body['auto'] is True
    for key in ('tempo_adjustment_pct', 'position', 'gain_db', 'base_bpm'):
        assert key in body
    assert body['duration'] > 0
    assert os.path.exists(os.path.join(app.config['OUTPUT_FOLDER'], body['output']))
