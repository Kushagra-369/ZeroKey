# test_aasist.py
import numpy as np
import aasist as A


def test_pad_fixed_long_is_truncated_deterministic():
    x = np.arange(100000, dtype=np.float32)
    out = A.pad_fixed(x)
    assert out.shape == (64600,)
    assert np.array_equal(out, x[:64600])


def test_pad_fixed_short_is_tiled_to_length():
    x = np.arange(1000, dtype=np.float32)
    out = A.pad_fixed(x)
    assert out.shape == (64600,)
    assert np.array_equal(out[:1000], x)


def test_strict_load_matches_checkpoint():
    m = A.AASIST()
    m.load()   # raises if construction args != checkpoint
    m.unload()


def test_score_batch_shape_and_finite_and_batch1():
    m = A.AASIST()
    m.load()
    audios = [np.random.randn(48000).astype(np.float32),
              np.random.randn(20000).astype(np.float32)]
    out = m.score_batch(audios, [16000, 16000])
    assert len(out) == 2 and all(np.isfinite(s) for s in out)
    assert len(m.score_batch(audios[:1], [16000])) == 1   # batch=1 path
    m.unload()


def test_scores_are_deterministic():
    m = A.AASIST()
    m.load()
    a = [np.random.randn(40000).astype(np.float32) for _ in range(3)]
    s1 = m.score_batch(a, [16000] * 3)
    s2 = m.score_batch(a, [16000] * 3)
    assert s1 == s2   # eval mode => bit-identical
    m.unload()
