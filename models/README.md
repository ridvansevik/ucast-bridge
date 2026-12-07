# Models

## silero_vad.onnx

Silero VAD v6 voice activity detector, used by `src/SileroVad.js` for subtitle-to-audio sync.

- Source: https://github.com/snakers4/silero-vad (`src/silero_vad/data/silero_vad.onnx`, release v6.3)
- SHA-256: `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`
- License: MIT, Copyright (c) 2020-present Silero Team (see `LICENSE-silero-vad.txt`)

Only the 8 kHz branch of the model is used. It runs in plain JavaScript; no ONNX runtime is needed.

## yamnet.bin

YAMNet audio event classifier (521 AudioSet classes), used by `src/Yamnet.js` to tell whether a live stream is a sports match (`src/MatchDetect.js`).

- Source: `https://storage.googleapis.com/audioset/yamnet.h5`, from https://github.com/tensorflow/models/tree/master/research/audioset/yamnet
- Source SHA-256 (`yamnet.h5`): `13c3308955bbfaef262f175ac9c40e47b134573a93984f009220dd7cc12a1744`
- Converted with `scripts/yamnet-convert.py`: BatchNorm layers folded into the convolutions, weights stored as Float16. This file is a modified form of the original weights.
- SHA-256 (`yamnet.bin`): `2a7689f3e225b6b234ac02c01336dfed944da53d3ea20cce0e02bb0d05c27220`
- License: Apache License 2.0, Copyright Google LLC (see `LICENSE-yamnet.txt`)

The JavaScript implementation matches the official Keras model (`yamnet.py` + `yamnet.h5`, TensorFlow 2.22) within 0.004 per class score on 3 test clips, with the same top class in all 123 patches (the difference is the Float16 rounding). Its log-mel features match the official TFLite model within 1e-5.

## match-model.json

Logistic regression over the log of YAMNet class scores averaged over ~10 s of audio. Output: probability that the stream is a sports match with a crowd and commentary.

- Trained on 3-minute audio excerpts of 61 public videos: 25 matches (football, basketball, volleyball, handball, tennis) and 36 other broadcasts (news, series, films, concerts including stadium concerts, studio shows with audiences, documentaries, sports studio talk).
- Leave-one-video-out: all 61 videos classified correctly by median; 94% of 10-second windows correct.
