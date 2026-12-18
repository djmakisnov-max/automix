import os


class Config:
    SECRET_KEY = os.environ.get('SECRET_KEY', 'dev-secret-key')
    UPLOAD_FOLDER = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'uploads')
    OUTPUT_FOLDER = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'output')
    MAX_CONTENT_LENGTH = 100 * 1024 * 1024  # 100 MB max upload
    ALLOWED_EXTENSIONS = {'mp3', 'wav', 'flac', 'ogg'}
    SAMPLE_RATE = 44100
    DEFAULT_CROSSFADE_DURATION = 8  # seconds
    VOLUME_THRESHOLD_DB = -20  # LUFS target
