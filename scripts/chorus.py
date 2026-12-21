# -*- coding: utf-8 -*-
"""高潮片段检测：给一首歌算「最像副歌」的一段（响度较满 + 旋律反复出现）。

用法：
    python chorus.py --input 歌曲音频 [--seconds 30]
输出（stdout 最后两行）：
    CHORUS: <start秒> <end秒>
    CHORUS_JSON: {"start":..,"end":..,"total":..,"score":..,"rep":..,"db":..}
"""
import argparse
import json
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


def detect(path, want=30.0):
    import numpy as np
    import librosa

    y, sr = librosa.load(path, sr=22050, mono=True)
    total = float(len(y)) / sr
    if total <= 1.0:
        return {'start': 0.0, 'end': round(total, 2), 'total': round(total, 2), 'score': 0.0, 'rep': 0.0, 'db': 0.0}
    want = max(15.0, min(float(want), 60.0))
    if total <= want * 1.15:
        return {'start': 0.0, 'end': round(min(want, total), 2), 'total': round(total, 2), 'score': 0.0, 'rep': 0.0, 'db': 0.0}

    hop = 512
    fps = sr / float(hop)
    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=hop)[0]
    chroma = librosa.feature.chroma_stft(y=y, sr=sr, n_fft=4096, hop_length=hop)

    # 压成 0.5 秒一块
    blk = max(1, int(round(fps * 0.5)))
    n = min(len(rms), chroma.shape[1]) // blk
    if n < 4:
        return {'start': 0.0, 'end': round(min(want, total), 2), 'total': round(total, 2), 'score': 0.0, 'rep': 0.0, 'db': 0.0}
    block_sec = blk / fps
    rms_b = rms[:n * blk].reshape(n, blk).mean(axis=1)
    ch_b = chroma[:, :n * blk].reshape(chroma.shape[0], n, blk).mean(axis=2)
    ch_b = ch_b / (np.linalg.norm(ch_b, axis=0, keepdims=True) + 1e-9)

    db = 20.0 * np.log10(rms_b + 1e-9)
    med_db = float(np.median(db))
    L = max(2, int(round(want / block_sec)))
    if L >= n:
        return {'start': 0.0, 'end': round(total, 2), 'total': round(total, 2), 'score': 0.0, 'rep': 0.0, 'db': 0.0}

    starts = list(range(0, n - L + 1, max(1, L // 8)))
    beats = list(range(0, n - L + 1, max(1, L // 4)))
    best = None
    for s in starts:
        W = ch_b[:, s:s + L]
        rep = 0.0
        for t in beats:
            if abs(t - s) < L:
                continue
            V = ch_b[:, t:t + L]
            if V.shape[1] != L:
                continue
            sim = float((W * V).sum(axis=0).mean())
            if sim > rep:
                rep = sim
        e = float(db[s:s + L].mean()) - med_db
        score = 0.55 * rep + 0.03 * max(-8.0, min(8.0, e))
        if best is None or score > best[0]:
            best = (score, s, rep, e)

    score, s, rep, e = best
    start = round(s * block_sec, 2)
    end = round(min(total, start + want), 2)
    return {'start': start, 'end': end, 'total': round(total, 2),
            'score': round(score, 4), 'rep': round(rep, 4), 'db': round(e, 2)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--seconds', type=float, default=30.0)
    a = ap.parse_args()
    r = detect(a.input, a.seconds)
    print('CHORUS: %.2f %.2f' % (r['start'], r['end']))
    print('CHORUS_JSON: ' + json.dumps(r, ensure_ascii=False))


if __name__ == '__main__':
    main()
