# Models

## silero_vad.onnx

Silero VAD v6 voice activity detector, used by `src/SileroVad.js` for subtitle-to-audio sync.

- Source: https://github.com/snakers4/silero-vad (`src/silero_vad/data/silero_vad.onnx`, release v6.3)
- SHA-256: `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`
- License: MIT, Copyright (c) 2020-present Silero Team (see `LICENSE-silero-vad.txt`)

Only the 8 kHz branch of the model is used. It runs in plain JavaScript; no ONNX runtime is needed.
