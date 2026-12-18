import uuid
from dataclasses import dataclass, field, asdict
from datetime import datetime
from typing import Optional


@dataclass
class Track:
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    filename: str = ""
    original_filename: str = ""
    file_path: str = ""
    duration: float = 0.0
    bpm: float = 0.0
    key: str = ""
    volume_db: float = 0.0
    sample_rate: int = 44100
    uploaded_at: datetime = field(default_factory=datetime.utcnow)
    is_normalized: bool = False
    is_beat_matched: bool = False
    tempo_adjustment: float = 0.0
    beat_times: list = field(default_factory=list)
    beat_anchor: float = 0.0
    beat_grid: list = field(default_factory=list)
    auto_beat_grid: list = field(default_factory=list)
    tempo_variable: bool = False
    waveform: list = field(default_factory=list)
    lufs: float = 0.0
    downbeat_offset: int = 0
    phrase_beats: int = 32

    def to_dict(self) -> dict:
        data = asdict(self)
        data.pop('auto_beat_grid', None)
        return data

    @staticmethod
    def from_dict(data: dict) -> 'Track':
        return Track(**{k: v for k, v in data.items() if k in Track.__dataclass_fields__})
