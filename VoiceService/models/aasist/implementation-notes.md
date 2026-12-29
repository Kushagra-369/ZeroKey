# AASIST — implementation notes

Submission of the official **AASIST** model (clovaai/aasist) to the Arena.
Variant: **AASIST only** (not AASIST-L). Built via the `submitting-arena-model`
skill on 2026-06-02.

## Source

- Repo: https://github.com/clovaai/aasist (MIT, NAVER Corp.)
- Architecture: `models/AASIST.py` → copied verbatim to `_net.py` (self-contained;
  depends only on torch/numpy).
- Checkpoint: `models/weights/AASIST.pth` (1.2 MB, sha256 51d2d9cf…1a1c0),
  ASVspoof2019 LA pretrained. Copied to `benchmarks/AASIST/AASIST.pth`.
- Config: `config/AASIST.conf` → `model_config` reproduced as `_D_ARGS` in the
  wrapper.

## Wrapper decisions

- Base class `AntiSpoofingModel` (batched), `score_batch` returns `logits[:, 1]`
  (class 1 = bona fide). Confirmed against the original
  `produce_evaluation_file`, which writes `batch_out[:, 1]` — higher = bona fide,
  so no sign flip needed.
- Eval window: deterministic first-64600-sample crop, tile-repeat if shorter
  (`pad_fixed`), matching clovaai/aasist `data_utils.pad()` used at dev/eval.
  No random crop.
- Weights loaded strictly in `load()` (test asserts strict load).
- No resampling — audio arrives at `expected_sample_rate = 16000`.
- params_millions = 0.297866 (counted from the loaded net).

## Batch-size sweep (RTX 4070 Ti SUPER, PCI index 1)

`CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=1`; torch ordinal 0 confirmed
as the 4070 Ti SUPER.

| batch_size | utt/s |
|:----------:|:-----:|
| 1  | 76.9  |
| 2  | 145.8 |
| 4  | 192.0 |
| 8  | 193.2 |
| 16 | 194.2 |
| 32 | 194.8 |  ← chosen (peak)
| 64 | OOM   |

Throughput plateaus from bs≈4; chose **batch_size = 32** (peak, no OOM).

## Datasets

Discovered dynamically: every `benchmarks/*/` dir with an `eval.yaml` →
ASVspoof2019_LA, ASVspoof2021_DF, ASVspoof2021_LA, CD-ADD, InTheWild (5).
Registered in the local-dataset registry; evaluated local-only (no `--no-local`).

## Guideline discrepancies

- Minor doc gap: `run --datasets` uses `action="append"`, so a custom subset of
  datasets must be passed as repeated flags
  (`--datasets A --datasets B`), not space-separated (`--datasets A B`) — the
  latter fails with "unrecognized arguments". `docs/submitting/submit-model.md`
  only shows `--datasets all` or a single id, so this isn't strictly wrong, but
  a one-line note would help. (Propose to user before editing official docs.)

## Results

| Dataset | EER % | n_trials | skipped |
|---------|------:|---------:|--------:|
| ASVspoof2019_LA (in-domain) | 0.829 | 71,237 | 0 |
| ASVspoof2021_LA | 12.346 | 181,566 | 0 |
| ASVspoof2021_DF | 17.040 | 611,829 | 0 |
| InTheWild | 43.015 | 31,779 | 0 |
| CD-ADD | 51.052 | 20,786 | 0 |

In-domain 0.83% reproduces the AASIST paper. All `reproduce --scoring` passed
(Δ 0.0e+00). Published to `SpeechAntiSpoofingBenchmarks/AASIST`
(sha `e842653…`); 5 PRs merged. **Arena: gold tier, rank #1 of 4.**

## Submission path note

Used the manual two-upload path (new-model.md "Submitting manually") instead of
`speech-spoof-bench submit`, because we already had all 5 `scores.txt` and
`submit` re-runs the full runner (the 33 GB DF set would re-run ~1 h) and can
404/re-stream with locally-registered datasets.
