"""Streaming ASR wrapper around sherpa-onnx OnlineRecognizer (CPU)."""
import os
import threading
import time

import numpy as np
import sherpa_onnx

SAMPLE_RATE = 16000
MODEL_NAME = "sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20"

ENCODER = "encoder-epoch-99-avg-1.int8.onnx"
DECODER = "decoder-epoch-99-avg-1.onnx"
JOINER = "joiner-epoch-99-avg-1.int8.onnx"
TOKENS = "tokens.txt"

ROOT = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(ROOT, "models", MODEL_NAME)


def model_ready():
    return all(os.path.exists(os.path.join(MODEL_DIR, f)) for f in (ENCODER, DECODER, JOINER, TOKENS))


def default_threads():
    env = os.environ.get("ASR_THREADS")
    if env:
        try:
            return max(1, int(env))
        except ValueError:
            pass
    return max(1, min(4, (os.cpu_count() or 2) // 2))


class Engine:
    def __init__(self, num_threads=None):
        self.num_threads = num_threads or default_threads()
        self._rec = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=os.path.join(MODEL_DIR, TOKENS),
            encoder=os.path.join(MODEL_DIR, ENCODER),
            decoder=os.path.join(MODEL_DIR, DECODER),
            joiner=os.path.join(MODEL_DIR, JOINER),
            num_threads=self.num_threads,
            sample_rate=SAMPLE_RATE,
            feature_dim=80,
            enable_endpoint_detection=True,
            rule1_min_trailing_silence=2.4,
            rule2_min_trailing_silence=0.8,
            rule3_min_utterance_length=20.0,
            decoding_method="greedy_search",
            provider="cpu",
        )
        self._lock = threading.Lock()

    def create_session(self, source):
        return Session(self, source)


class Session:
    """One continuous audio stream; endpoint detection splits it into utterances."""

    def __init__(self, engine, source):
        self._rec = engine._rec
        self._lock = engine._lock
        self.source = source
        self._stream = self._rec.create_stream()
        self._seg_id = 0
        self._last_partial = ""
        self._closed = False

    def _decode_ready(self):
        while self._rec.is_ready(self._stream):
            self._rec.decode_stream(self._stream)

    def _text(self):
        res = self._rec.get_result(self._stream)
        text = res if isinstance(res, str) else getattr(res, "text", "")
        return text.strip()

    def _final_event(self, text):
        ev = {
            "type": "final",
            "text": text,
            "source": self.source,
            "id": self._seg_id,
            "ts": int(time.time() * 1000),
        }
        self._seg_id += 1
        return ev

    def feed(self, samples):
        """Feed mono float32 16kHz samples. Returns a list of partial/final events."""
        events = []
        samples = np.ascontiguousarray(samples, dtype=np.float32)
        with self._lock:
            if self._closed:
                return events
            self._stream.accept_waveform(SAMPLE_RATE, samples)
            self._decode_ready()
            if self._rec.is_endpoint(self._stream):
                text = self._text()
                self._rec.reset(self._stream)
                self._last_partial = ""
                if text:
                    events.append(self._final_event(text))
            else:
                text = self._text()
                if text and text != self._last_partial:
                    self._last_partial = text
                    events.append(
                        {
                            "type": "partial",
                            "text": text,
                            "source": self.source,
                            "id": self._seg_id,
                        }
                    )
        return events

    def finish(self):
        """Flush whatever is left in the stream and return a final event if non-empty."""
        events = []
        with self._lock:
            if self._closed:
                return events
            self._closed = True
            tail = np.zeros(int(SAMPLE_RATE * 0.66), dtype=np.float32)
            self._stream.accept_waveform(SAMPLE_RATE, tail)
            self._stream.input_finished()
            self._decode_ready()
            text = self._text()
            self._last_partial = ""
            if text:
                events.append(self._final_event(text))
        return events
