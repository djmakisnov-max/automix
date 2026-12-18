import numpy as np
import pytest
import soundfile as sf

from automix.app import create_app
from automix.config import Config
from automix.routes import tracks as tracks_module
from automix.routes import playback as playback_module


@pytest.fixture
def app(tmp_path):
    """Flask app wired to throwaway upload/output folders."""

    class TestConfig(Config):
        TESTING = True
        UPLOAD_FOLDER = str(tmp_path / 'uploads')
        OUTPUT_FOLDER = str(tmp_path / 'output')

    application, _socketio = create_app(TestConfig)
    return application


@pytest.fixture
def client(app):
    return app.test_client()


@pytest.fixture(autouse=True)
def _reset_state():
    """Clear the in-memory stores so tests are independent."""
    tracks_module.tracks_store.clear()
    tracks_module.track_queue.clear()
    playback_module.playback_state.update({
        'is_playing': False,
        'current_track_id': None,
        'current_track_index': 0,
        'queue': [],
    })
    yield


@pytest.fixture
def make_wav(tmp_path):
    """Create a short sine-wave WAV file and return its path."""

    def _make(name='track.wav', duration=1.0, freq=440.0, sr=44100):
        t = np.linspace(0, duration, int(sr * duration), endpoint=False)
        data = (0.3 * np.sin(2 * np.pi * freq * t)).astype(np.float32)
        path = tmp_path / name
        sf.write(str(path), data, sr)
        return str(path)

    return _make
