# -*- coding: utf-8 -*-
"""翻唱流水线：人声/伴奏分离(demucs) -> 音色转换(Seed-VC) -> 混回伴奏(ffmpeg)。

用法：
    python cover.py --input 歌曲音频 --ref 参考音.wav --out 成品.wav
                    [--steps 50] [--cfg-rate 0.5] [--pitch 0] [--work 工作目录]
                    [--work-dir 临时目录] [--keep-work]

每一步都会往 stdout 打一行 [stage] 进度（AstrBot 插件读它判断阶段）。
"""
import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

def _setup_tmpdir():
    """把临时目录固定到工作区里的可写目录：Windows 的 %TEMP% 偶尔建不了文件，scipy 导入时会炸（tempfile.mkstemp 失败）。"""
    import tempfile
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    cands = []
    v = os.environ.get("WHALELIFE_TMP")
    if v:
        cands.append(v)
    cands.append(os.path.join(base, "tmp", "pytemp"))
    for d in cands:
        try:
            os.makedirs(d, exist_ok=True)
            probe = os.path.join(d, ".wtest_%d" % os.getpid())
            with open(probe, "wb") as f:
                f.write(b"ok")
            os.remove(probe)
        except Exception:
            continue
        os.environ["WHALELIFE_TMP"] = d
        os.environ["TMPDIR"] = d
        os.environ["TEMP"] = d
        os.environ["TMP"] = d
        tempfile.tempdir = d
        return d
    return None


_setup_tmpdir()


try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

SEEDVC_ROOT = os.environ.get('WHALELIFE_SING_ROOT') or (os.path.join(os.path.expanduser('~'), 'seed-vc') if os.path.isdir(os.path.join(os.path.expanduser('~'), 'seed-vc')) else '')
SEEDVC_PY = os.environ.get('WHALELIFE_SING_PYTHON') or os.path.join(SEEDVC_ROOT, '.venv', 'Scripts', 'python.exe')
SEEDVC_RUNNER = os.path.join(SEEDVC_ROOT, 'run_seedvc.py')
REFS_DIR = os.path.join(SEEDVC_ROOT, 'refs')
FFMPEG = os.environ.get('WHALELIFE_FFMPEG') or 'ffmpeg'
OLLAMA = (os.environ.get('WHALELIFE_SING_OLLAMA') or 'http://127.0.0.1:11434').rstrip('/')
AUDIO_EXTS = {'.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac', '.wma', '.opus', '.ape'}
ACC_KEYS = ('伴奏', 'instrumental', 'off vocal', 'offvocal', 'off-vocal', 'karaoke')

COVER_CACHE = os.environ.get('WHALELIFE_COVER_CACHE') or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data', 'cover', 'cache')
CHORUS_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'chorus.py')
OPTIONAL_TIMEOUT = min(180, max(5, int(os.environ.get('WHALELIFE_COVER_WAIT_MS', '900000')) // 5000))


def file_sig(path):
    try:
        st = os.stat(path)
        return [os.path.normcase(os.path.abspath(path)), st.st_size, int(st.st_mtime)]
    except OSError:
        return [os.path.normcase(os.path.abspath(path)), 0, 0]


def reuse_key(**parts):
    payload = json.dumps(parts, ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(payload.encode('utf-8')).hexdigest()[:16]



def log(stage, msg):
    print('[%s] %s' % (stage, msg), flush=True)


def avail_commit_gb():
    """系统当前可用的提交内存（RAM + 页面文件余量），GB；拿不到就返回 None。"""
    try:
        if sys.platform.startswith('win'):
            import ctypes
            class _MS(ctypes.Structure):
                _fields_ = [('dwLength', ctypes.c_ulong), ('dwMemoryLoad', ctypes.c_ulong),
                            ('ullTotalPhys', ctypes.c_ulonglong), ('ullAvailPhys', ctypes.c_ulonglong),
                            ('ullTotalPageFile', ctypes.c_ulonglong), ('ullAvailPageFile', ctypes.c_ulonglong),
                            ('ullTotalVirtual', ctypes.c_ulonglong), ('ullAvailVirtual', ctypes.c_ulonglong),
                            ('ullAvailExtendedVirtual', ctypes.c_ulonglong)]
            st = _MS()
            st.dwLength = ctypes.sizeof(_MS)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                return None
            return st.ullAvailPageFile / (1024.0 ** 3)
        with open('/proc/meminfo', 'r') as fh:
            for line in fh:
                if line.startswith('MemAvailable:'):
                    return int(line.split()[1]) / (1024.0 ** 2)
    except Exception:
        return None
    return None


def is_oom(text):
    t = (text or '').lower()
    return (('out of memory' in t) or ('outofmemoryerror' in t) or ('cuda_error_out_of_memory' in t)
            or ('页面文件太小' in t) or ('os error 1455' in t) or ('paging file' in t))


LOW_COMMIT_GB = 3.0


def run(cmd, cwd=None, timeout=None, env=None):
    p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        out, err = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        p.kill()
        p.wait(timeout=5)
        raise RuntimeError('命令超时：%s' % (' '.join(cmd[:3])))
    return p.returncode, out.decode('utf-8', 'replace'), err.decode('utf-8', 'replace')


def free_ollama():
    """让 Ollama 把聊天模型请出显存，给 demucs / Seed-VC 腾地方。"""
    try:
        import urllib.request
        with urllib.request.urlopen(OLLAMA + '/api/ps', timeout=5) as r:
            data = json.loads(r.read().decode('utf-8'))
        names = sorted({m.get('model') or m.get('name') for m in data.get('models', []) if m.get('model') or m.get('name')})
        for n in names:
            req = urllib.request.Request(
                OLLAMA + '/api/generate',
                data=json.dumps({'model': n, 'prompt': '', 'keep_alive': 0}).encode('utf-8'),
                headers={'Content-Type': 'application/json'},
            )
            try:
                urllib.request.urlopen(req, timeout=30).read()
            except Exception:
                pass
        if names:
            time.sleep(3)
        return names
    except Exception:
        return []


def to_wav(src, dst, channels=2, start=0.0, duration=0.0):
    cmd = [FFMPEG, '-y', '-hide_banner', '-loglevel', 'error']
    if start and start > 0:
        cmd += ['-ss', '%.3f' % start]
    cmd += ['-i', src, '-vn']
    if duration and duration > 0:
        cmd += ['-t', '%.3f' % duration]
    cmd += ['-ac', str(channels), '-ar', '44100', '-c:a', 'pcm_s16le', dst]
    code, out, err = run(cmd, timeout=600)
    if code != 0:
        raise RuntimeError('ffmpeg 转码失败：' + (err or out)[-300:])


def duration_of(path):
    code, out, err = run([FFMPEG, '-hide_banner', '-i', path], timeout=60)
    m = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', err or out)
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def normname(x):
    return re.sub(r'[\s\-_（）()\[\]【】·.．《》〈〉]', '', str(x)).lower()


def mean_volume_db(path):
    code, out, err = run([FFMPEG, '-hide_banner', '-loglevel', 'info', '-i', path,
                          '-af', 'volumedetect', '-f', 'null', '-'], timeout=120)
    m = re.search(r'mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB', (err or '') + (out or ''))
    return float(m.group(1)) if m else None

def loudness_lufs(path):
    """EBU R128 积分响度（带门限，跳过静音段，比整轨平均电平更接近人耳感受）。"""
    code, out, err = run([FFMPEG, '-hide_banner', '-nostats', '-i', path,
                          '-af', 'ebur128', '-f', 'null', '-'], timeout=300)
    vals = re.findall(r'^\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS', err or '', re.M)
    if not vals:
        return None
    v = float(vals[-1])
    return v if v > -60.0 else None


def find_accompaniment(src_path):
    """同目录里找同名伴奏（如 大鱼伴奏.mp3 / 大鱼 (伴奏).mp3）。"""
    folder = os.path.dirname(os.path.abspath(src_path))
    base = normname(os.path.splitext(os.path.basename(src_path))[0])
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    for name in names:
        ext = os.path.splitext(name)[1].lower()
        if ext not in AUDIO_EXTS:
            continue
        p = os.path.join(folder, name)
        if os.path.normcase(os.path.abspath(p)) == os.path.normcase(os.path.abspath(src_path)):
            continue
        n = normname(os.path.splitext(name)[0])
        if not any(k in n for k in ACC_KEYS):
            continue
        if base and base in n:
            return p
    return None


def str2bool(v):
    if isinstance(v, bool):
        return v
    return str(v).strip().lower() in ('1', 'true', 'yes', 'y', 'on')


def dereverb(src, dst, strength=0.35):
    """轻量去混响：STFT 幅度谱上做迟滞混响谱减（Lebart 法），strength 0~1。失败就原样返回 src。"""
    try:
        import numpy as np
        import librosa
        import soundfile as sf
        x, sr = sf.read(src, always_2d=True)
        outs = []
        a = float(np.exp(-512.0 / (0.35 * sr)))  # 约 0.35 秒的迟滞混响衰减
        for c in range(x.shape[1]):
            S = librosa.stft(x[:, c].astype('float32'), n_fft=2048, hop_length=512)
            mag = np.abs(S)
            rev = np.zeros_like(mag)
            for t in range(1, mag.shape[1]):
                rev[:, t] = np.maximum(a * rev[:, t - 1], (1.0 - a) * mag[:, t - 1])
            gain = np.maximum(1.0 - float(strength) * rev / (mag + 1e-8), 0.35)
            try:
                from scipy.ndimage import uniform_filter
                gain = uniform_filter(gain, size=(3, 3))
            except Exception:
                pass
            outs.append(librosa.istft(S * gain, hop_length=512, length=len(x[:, c])))
        sf.write(dst, np.stack(outs, axis=1).astype('float32'), sr, subtype='PCM_16')
        return dst
    except Exception as e:
        log('prep', '去混响失败，跳过：%s' % e)
        return src


def denoise(src, dst, strength=0.35):
    """轻量降噪：每频点取时间上的第 10 百分位当噪声底，按 strength 谱减（最多压到 0.2）。失败就原样返回 src。"""
    try:
        import numpy as np
        import librosa
        import soundfile as sf
        x, sr = sf.read(src, always_2d=True)
        outs = []
        for c in range(x.shape[1]):
            S = librosa.stft(x[:, c].astype('float32'), n_fft=2048, hop_length=512)
            mag = np.abs(S)
            noise = np.percentile(mag, 10, axis=1, keepdims=True)
            gain = np.maximum(1.0 - float(strength) * noise / (mag + 1e-8), 0.5)
            try:
                from scipy.ndimage import uniform_filter
                gain = uniform_filter(gain, size=(5, 5))
            except Exception:
                pass
            outs.append(librosa.istft(S * gain, hop_length=512, length=len(x[:, c])))
        sf.write(dst, np.stack(outs, axis=1).astype('float32'), sr, subtype='PCM_16')
        return dst
    except Exception as e:
        log('prep', '降噪失败，跳过：%s' % e)
        return src


def estimate_lag_ms(orig_path, conv_path, max_ms=400):
    """换声后的人声相对原唱人声有没有时间偏移。返回 (lag_ms, 说明)：lag 正 = 换声的比原唱晚。

    统一到 16 kHz 分析，在前 / 中 / 后各取一段 4 秒的 10 ms 幅度包络，做归一化互相关：
    主峰够高（>0.55）、跟相隔 50 ms 以外的次峰拉开（>0.10）、峰不落在边界、
    至少两段结论一致（差 ≤20 ms）才取中位数。安静、恒定、边界或各段对不上 → 返回 0（保持原位）。"""
    try:
        import numpy as np
        import soundfile as sf
        a, sr_a = sf.read(orig_path, always_2d=True)
        b, sr_b = sf.read(conv_path, always_2d=True)
        a = a.mean(axis=1).astype('float64')
        b = b.mean(axis=1).astype('float64')
        target = 16000

        def mono16(x, sr):
            if sr == target or len(x) == 0:
                return x
            n = int(round(len(x) * target / float(sr)))
            return np.interp(np.linspace(0, len(x) - 1, max(n, 1)), np.arange(len(x)), x)

        a = mono16(a, sr_a)
        b = mono16(b, sr_b)
        hop = int(target * 0.01)

        def env(x):
            n = len(x) // hop
            if n <= 0:
                return np.zeros(0)
            return np.sqrt(np.mean(x[:n * hop].reshape(n, hop) ** 2, axis=1))

        ea = env(a)
        eb = env(b)
        n = min(len(ea), len(eb))
        if n < 100:
            return 0, '音频太短，没法比对'
        ea = ea[:n].astype('float64')
        eb = eb[:n].astype('float64')
        maxlag = min(int(max_ms / 10), n // 4)
        wlen = min(n, 400)  # 4 秒一窗
        starts = sorted({0, max(0, (n - wlen) // 2), max(0, n - wlen)})
        found = []
        for st in starts:
            xw = ea[st:st + wlen]
            yw = eb[st:st + wlen]
            if xw.std() < 1e-6 or yw.std() < 1e-6:
                continue
            xw = xw - xw.mean()
            yw = yw - yw.mean()
            den = float(np.sqrt(np.sum(xw * xw) * np.sum(yw * yw)))
            if den < 1e-9:
                continue
            best, best_lag = -2.0, 0
            vals = {}
            for lag in range(-maxlag, maxlag + 1):
                if lag >= 0:
                    x, y = xw[:wlen - lag], yw[lag:]
                else:
                    x, y = xw[-lag:], yw[:wlen + lag]
                c = float(np.dot(x, y) / den)
                vals[lag] = c
                if c > best + 1e-12 or (abs(c - best) <= 1e-12 and abs(lag) < abs(best_lag)):
                    best, best_lag = c, lag
            if abs(best_lag) >= maxlag:
                continue  # 峰落在边界：不是对齐，是滑出去了
            if best < 0.55:
                continue  # 包络不够像（静音 / 恒定 / 噪声）
            second = max([v for k, v in vals.items() if abs(k - best_lag) > 5] or [-2.0])
            if best - second < 0.10:
                continue  # 主峰不突出
            found.append(best_lag * 10)
        if len(found) >= 2:
            med = float(np.median(found))
            if max(abs(f - med) for f in found) <= 20:
                return int(med), '多段一致'
            return 0, '各段偏移对不上（%s ms），保持原位' % '/'.join(str(f) for f in found)
        if len(found) == 1:
            lag = found[0]
            return (int(lag), '仅一段可信') if abs(lag) >= 20 else (0, '偏移不到 20 ms')
        return 0, '包络相关峰值不可信（静音、恒定或噪声），保持原位'
    except Exception as exc:
        return 0, '比对失败：%s' % exc


def shift_pitch_file(src, dst, semitones, sr=44100):
    """整轨等量移调并保持时长：asetrate 改音高 + atempo 补回速度。成功返回 True。"""
    try:
        f = 2.0 ** (float(semitones) / 12.0)
        if f <= 0:
            return False
        atempo = min(2.0, max(0.5, 1.0 / f))
        filt = 'asetrate=%.2f,aresample=%d,atempo=%.6f' % (sr * f, sr, atempo)
        code, o, e = run([FFMPEG, '-y', '-hide_banner', '-loglevel', 'error', '-i', src,
                          '-af', filt, '-ar', str(sr), '-ac', '2', '-c:a', 'pcm_s16le', dst], timeout=600)
        return code == 0 and os.path.isfile(dst) and os.path.getsize(dst) > 44
    except Exception as exc:
        log('mix', '伴奏移调异常：%s' % exc)
        return False


def _ac_peak(frame, sr, fmin=70.0, fmax=1000.0):
    """归一化自相关峰（看这一帧有没有可靠周期性；吸气/噪声应该很低）。"""
    import numpy as np
    f = frame - frame.mean()
    e = float(np.dot(f, f))
    if e < 1e-12:
        return 0.0
    lo = max(1, int(sr / fmax))
    hi = min(len(f) - 2, int(sr / fmin))
    if hi <= lo:
        return 0.0
    ac = np.correlate(f, f, mode='full')[len(f) - 1:] / e
    return float(np.max(ac[lo:hi + 1]))


def _flatness(frame, sr):
    import numpy as np
    w = frame * np.hanning(len(frame))
    p = np.abs(np.fft.rfft(w)) ** 2
    freqs = np.fft.rfftfreq(len(w), 1.0 / sr)
    band = p[(freqs >= 1000) & (freqs <= 8000)] + 1e-12
    if band.size < 8:
        return 0.0
    return float(np.exp(np.mean(np.log(band))) / np.mean(band))


def breath_remix(vc_path, lead_path, align_ms, out_path, strength=0.35):
    """气口局部回混：换声后缺失的句间吸气，按未处理的原主唱轨局部补回。

    只动低能量、无可靠音高、宽带、像吸气的短段；按 strength 混合（0~1），进出一段 30 ms 余弦淡入淡出。
    align_ms 的平移在这里一次做完。返回 (输出路径或 None, 采用段数, 候选段数)。"""
    import numpy as np
    import soundfile as sf
    c, sr_c = sf.read(vc_path, always_2d=True)
    b, sr_b = sf.read(lead_path, always_2d=True)
    if sr_c != sr_b:
        log('mix', '气口回混：两支采样率不同（%d / %d），跳过' % (sr_c, sr_b))
        return None, 0, 0
    sr = sr_c
    c = c.astype('float64')
    if c.ndim == 1:
        c = c[:, None]
    bm = b.mean(axis=1).astype('float64')  # 原主唱（单声道）
    # 换声对齐到原主唱时间轴（晚则补零、早则裁头），长度补齐/裁到 L
    if align_ms > 0:
        sh = int(round(align_ms * sr / 1000.0))
        c = np.concatenate([np.zeros((sh, c.shape[1])), c], axis=0)
    elif align_ms < 0:
        c = c[int(round(-align_ms * sr / 1000.0)):]
    L = len(bm)
    if len(c) < L:
        c = np.concatenate([c, np.zeros((L - len(c), c.shape[1]))], axis=0)
    c = c[:L]
    cm = c.mean(axis=1)

    hop = int(sr * 0.01)
    win = int(sr * 0.04)

    def rms_db(x):
        n = (len(x) - win) // hop + 1 if len(x) > win else 0
        if n <= 0:
            return np.zeros(0)
        idx = np.arange(n) * hop
        cs = np.concatenate([[0.0], np.cumsum(x * x)])
        e = (cs[idx + win] - cs[idx]) / float(win)
        return 10.0 * np.log10(np.maximum(e, 1e-12))

    lb = rms_db(bm)
    lc = rms_db(cm)
    n = min(len(lb), len(lc))
    lb, lc = lb[:n], lc[:n]
    if n < 60:
        return None, 0, 0
    noise = float(np.percentile(lb, 10))
    voiced = lb > noise + 6.0
    if int(voiced.sum()) < 20:
        return None, 0, 0
    v_global = float(np.median(lb[voiced]))
    cand = (lb > noise + 6.0) & (lb > v_global - 32.0) & (lb < v_global - 8.0)
    arr = cand.astype(bool)
    # 合并 ≤20 ms 的空隙
    segs = []
    i = 0
    while i < n:
        if arr[i]:
            j = i
            while j + 1 < n and (arr[j + 1] or (j + 2 < n and arr[j + 2])):
                j += 1
            segs.append((i, j))
            i = j + 1
        else:
            i += 1
    cand_count = len(segs)
    if cand_count == 0:
        return None, 0, 0

    vc_noise = float(np.percentile(lc, 10))
    vc_voiced = lc > vc_noise + 6.0
    mask = np.zeros(L, dtype='float64')
    gain_arr = np.ones(L, dtype='float64')
    accepted = 0
    for (s0, s1) in segs:
        dur_ms = (s1 - s0 + 1) * 10
        if dur_ms < 100 or dur_ms > 650:
            continue
        a0, a1 = s0 + 3, s1 - 3  # 边界留 30 ms 保护
        if a1 - a0 + 1 < 4:
            continue
        peaks, flats = [], []
        for fi in range(a0, a1 + 1):
            st = fi * hop
            fr = bm[st:st + win]
            if len(fr) < win:
                fr = np.concatenate([fr, np.zeros(win - len(fr))])
            peaks.append(_ac_peak(fr, sr))
            flats.append(_flatness(fr, sr))
        if float(np.mean([p < 0.35 for p in peaks])) < 0.8:
            continue  # 有可靠音高的（带音高的气声、尾音、弱元音）不动
        lo = max(0, s0 - 200)
        hi = min(n, s1 + 201)
        nb_f = []
        for fi in range(lo, hi):
            if voiced[fi] and (fi < a0 - 5 or fi > a1 + 5):
                st = fi * hop
                fr = bm[st:st + win]
                if len(fr) >= win:
                    nb_f.append(_flatness(fr, sr))
        if len(nb_f) < 5:
            continue
        if float(np.median(flats)) <= float(np.percentile(nb_f, 75)):
            continue  # 不够“宽带”，更像元音
        vb = [lb[fi] for fi in range(lo, hi) if voiced[fi] and (fi < a0 - 5 or fi > a1 + 5)]
        vcv = [lc[fi] for fi in range(lo, hi) if vc_voiced[fi] and (fi < a0 - 5 or fi > a1 + 5)]
        if not vb or not vcv:
            continue
        V_B = float(np.median(vb))
        V_C = float(np.median(vcv))
        B_ev = float(np.median(lb[a0:a1 + 1]))
        C_ev = float(np.median(lc[a0:a1 + 1]))
        if (C_ev - V_C) >= (B_ev - V_B) - 6.0:
            continue  # 换声侧已经有这口吸气（或只弱一点），不用补
        g = 10.0 ** (min(6.0, max(-6.0, V_C - V_B)) / 20.0)
        st_s = a0 * hop
        en_s = min(L, (a1 + 1) * hop)
        if en_s - st_s < 4:
            continue
        nf = max(1, min(int(sr * 0.03), (en_s - st_s) // 2))
        ramp = np.ones(en_s - st_s, dtype='float64')
        ramp[:nf] = 0.5 * (1 - np.cos(np.pi * np.arange(nf) / float(nf)))
        ramp[-nf:] = 0.5 * (1 + np.cos(np.pi * (np.arange(nf) + 1) / float(nf + 1)))
        mask[st_s:en_s] = np.maximum(mask[st_s:en_s], ramp)
        gain_arr[st_s:en_s] = g
        accepted += 1
    if accepted == 0:
        return None, 0, cand_count
    w = float(min(1.0, max(0.0, strength))) * mask
    y = (1.0 - w[:, None]) * c + (w * gain_arr * bm)[:, None]
    sf.write(out_path, y.astype('float32'), sr, subtype='PCM_16')
    return out_path, accepted, cand_count


def add_vocal_space(src, dst, mix=0.25, seconds=1.3, predelay_ms=25.0):
    """给人声加一点空间感（短混响）：合成一段带高频衰减的扩散尾巴，干湿按 mix（湿声 RMS / 干声 RMS）叠加。

    Seed-VC 换出来的干声是贴耳、完全干的，伴奏却带着原曲的混响/空间，直接叠起来会像「贴在伴奏上面」。
    这里补一层短混响（默认 1.3 秒、湿声约比干声低 12 dB）把人和伴奏粘在同一个空间里；湿声左右去相关，顺带补一点宽度。
    mix<=0 时原样写出。
    """
    import numpy as np
    import soundfile as sf
    from scipy.signal import butter, fftconvolve, sosfilt
    x, sr = sf.read(src, always_2d=True)
    x = x.astype('float32')
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    else:
        x = x[:, :2]
    if not (mix and mix > 0) or seconds <= 0 or len(x) == 0:
        sf.write(dst, x, sr, subtype='FLOAT')
        return
    seconds = max(0.2, min(4.0, float(seconds)))
    n = int(sr * seconds)
    rng = np.random.default_rng(20261227)
    t = np.arange(n, dtype='float64') / float(sr)
    env = np.exp(-6.9078 * t / seconds) * (1.0 - np.exp(-t / 0.015))  # 60 dB 衰减；起头淡入，避免咔哒
    sos_hp = butter(2, 220.0, btype='highpass', fs=sr, output='sos')
    sos_lp = butter(2, 5200.0, btype='lowpass', fs=sr, output='sos')
    pre = int(sr * max(0.0, min(80.0, float(predelay_ms))) / 1000.0)
    irs = []
    for ch in range(2):
        noise = rng.standard_normal(n).astype('float32')
        tail = sosfilt(sos_lp, sosfilt(sos_hp, noise)) * env.astype('float32')
        ir = np.concatenate([np.zeros(pre, dtype='float32'), tail])
        # 早反射：前几十毫秒几条稀疏的散射，让尾巴不只是一团噪声
        early = np.zeros_like(ir)
        for k in range(6):
            pos = pre + int(sr * (0.008 + 0.011 * k + 0.004 * ch))
            if pos < len(early) - 1:
                early[pos] += float(rng.standard_normal()) * (0.55 ** k)
        ir = ir + 0.25 * early
        irs.append((ir / (float(np.sqrt(np.sum(ir.astype('float64') ** 2))) + 1e-9)).astype('float32'))
    mono = x.mean(axis=1).astype('float32')
    wet = np.stack([fftconvolve(mono, irs[0])[:len(x)], fftconvolve(mono, irs[1])[:len(x)]], axis=1).astype('float32')
    dry_rms = float(np.sqrt(np.mean(x.astype('float64') ** 2))) + 1e-12
    wet_rms = float(np.sqrt(np.mean(wet.astype('float64') ** 2))) + 1e-12
    g = float(mix) * dry_rms / wet_rms
    y = (x + wet * np.float32(g)).astype('float32')
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    if peak > 0.98:
        y *= 0.98 / peak
    sf.write(dst, y, sr, subtype='FLOAT')



def split_backing(voc, work, model='UVR_MDXNET_KARA_2.onnx'):
    try:
        return _split_backing(voc, work, model)
    except Exception as exc:
        log('separate', '和声分离失败，按原样整轨换声：%s' % exc)
        return None, None


def _split_backing(voc, work, model):
    """把和声从人声里拆出来：返回 (主唱 wav, 和声 wav)。

    单独的 helper 进程去跑（scripts/karaoke.py）：audio_separator 会 import torch/onnxruntime，
    在本进程里 import 之后再起 Seed-VC 子进程会崩（0xC0000005）。缺了 audio_separator 或失败就返回 (None, None)。
    """
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'karaoke.py')
    if not os.path.isfile(script):
        log('separate', '找不到 karaoke.py，跳过和声保留')
        return None, None
    out_dir = os.path.join(work, 'kara')
    os.makedirs(out_dir, exist_ok=True)
    env = dict(os.environ)
    env.update({'PYTHONIOENCODING': 'utf-8', 'PYTHONUTF8': '1'})
    t = time.time()
    code, so, se = run([SEEDVC_PY, '-u', script, '--input', voc, '--out-dir', out_dir, '--model', model],
                       cwd=SEEDVC_ROOT, timeout=OPTIONAL_TIMEOUT, env=env)
    if code == 2:
        log('separate', '没装 audio_separator，跳过和声保留：' + (so or se)[-200:])
        return None, None
    if code != 0:
        log('separate', '和声分离失败，按原样整轨换声：' + ((se or '') + (so or ''))[-300:])
        return None, None
    lead = backing = None
    for line in (so or '').splitlines():
        if line.startswith('LEAD: '):
            lead = line[6:].strip()
        elif line.startswith('BACKING: '):
            backing = line[9:].strip()
    if not (lead and os.path.isfile(lead) and os.path.getsize(lead) > 44):
        log('separate', '和声分离没产出主唱轨，按原样整轨换声')
        return None, None
    if not (backing and os.path.isfile(backing) and os.path.getsize(backing) > 44):
        return lead, None
    bk_db = mean_volume_db(backing)
    if bk_db is not None and bk_db < -55.0:
        log('separate', '和声分离完成（%.1f 秒），但没检出和声（%.1f dB），只用主唱轨' % (time.time() - t, bk_db))
        return lead, None
    log('separate', '和声分离完成（%.1f 秒）：主唱 %s，和声 %.1f dB' % (time.time() - t, os.path.basename(lead), bk_db if bk_db is not None else -99.0))
    return lead, backing


def cache_meta(path, tracks):
    # 旧版也最后写 meta.json。缺轨、占用或写入中都视作未命中。
    try:
        with open(path, encoding='utf-8') as f:
            meta = json.load(f)
        if not isinstance(meta, dict) or 'no_acc' not in meta:
            return None
        for track in tracks:
            with open(track, 'rb') as f:
                header = f.read(12)
                size = os.fstat(f.fileno()).st_size
                if size <= 44 or header[:4] != b'RIFF' or header[8:] != b'WAVE' or int.from_bytes(header[4:8], 'little') + 8 > size:
                    return None
        return meta
    except (OSError, ValueError):
        return None


def main():
    if not SEEDVC_ROOT or not os.path.isdir(SEEDVC_ROOT):
        raise SystemExit('没找到 Seed-VC 目录：在「翻唱」的设置里填 seed_vc_root，或设环境变量 WHALELIFE_SING_ROOT')
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--ref', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--steps', type=int, default=50)
    ap.add_argument('--cfg-rate', type=float, default=0.7)
    ap.add_argument('--pitch', type=int, default=0, help='变调半音数，默认 0；有伴奏时人声和伴奏（含保留的和声）会一起等量移调，保持时长')
    ap.add_argument('--vocal-offset-db', type=float, default=0.0,
                    help='人声在「原曲人声/伴奏平衡」基础上的微调（LU）：0 = 沿用原曲平衡，正数人声更靠前，负数更靠后；范围 -12~6')
    ap.add_argument('--work-dir', default=None)
    ap.add_argument('--keep-work', action='store_true')
    ap.add_argument('--start', type=float, default=0.0, help='片段起点（秒），0 = 从头')
    ap.add_argument('--duration', type=float, default=0.0, help='只取这么多秒（秒），0 = 整首')
    ap.add_argument('--sep-model', default='htdemucs')
    ap.add_argument('--no-free', action='store_true')
    ap.add_argument('--remix-only', action='store_true', help='只重混音：不分离、不换声，用上次缓存的干声和伴奏重新混（只改混音参数时用）')
    ap.add_argument('--f0-condition', type=str2bool, default=True, help='跟随原唱音高（默认开；关掉 = 不按原曲音高走）')
    ap.add_argument('--auto-f0-adjust', type=str2bool, default=False, help='自动微调音高：把源声有声帧的音高中位数移向参考音（默认关；歌声转换一般不开，可能把歌声拉向说话参考的音域）')
    ap.add_argument('--dereverb', type=float, default=0.0, help='换声前去混响强度 0~1（默认 0 = 不去）')
    ap.add_argument('--normalize-lufs', type=float, default=0.0, help='成品响度归一到这么多 LUFS（如 -14；0 = 不归一）')
    ap.add_argument('--auto-align', action='store_true', help='换声后对照原唱人声自动做时间偏移微调')
    ap.add_argument('--keep-backing', action='store_true', help='和声保留：把和声从人声里拆出来单独保留（不换声）再并回伴奏；需要 audio_separator')
    ap.add_argument('--preprocess', action='store_true', help='干声预处理：换声前依次去和声（丢弃和声，只留主唱）、去混响（未指定强度时用 0.35）、降噪 0.35')
    ap.add_argument('--breath-remix', action='store_true', help='气口局部回混：把换声后缺失的句间吸气，按未处理的原主唱轨局部补回（默认关）')
    ap.add_argument('--fp16', type=str2bool, default=False, help='低精度换声（fp16）：省显存、略快，但可能出哑音；默认关 = fp32')
    ap.add_argument('--warmth', type=float, default=0.0, help='暖化/去尖锐强度 0~1.5（0 = 关）：换声后补回中低频体、压 1kHz 硬感 / 2.8kHz 刺 / 高频毛刺')
    ap.add_argument('--reverb-mix', type=float, default=0.25, help='人声空间感：混响湿声 RMS / 干声 RMS（0 = 关，默认 0.25 ≈ 湿声 -12 dB）：把干声揉进伴奏的空间里')
    ap.add_argument('--reverb-seconds', type=float, default=1.3, help='混响衰减时长（秒，0.2~4，默认 1.3）')
    ap.add_argument('--chorus', action='store_true', help='只唱高潮：自动找副歌片段（响度较满 + 旋律重复），自动算起点和时长')
    ap.add_argument('--chorus-seconds', type=float, default=30.0, help='高潮片段取多少秒（默认 30）')
    args = ap.parse_args()
    args.steps = max(10, min(80, args.steps))
    if not args.f0_condition and (args.pitch != 0 or args.auto_f0_adjust):
        log('prep', '关掉了「跟随原唱音高」：移调和自动微调音高不起作用，已忽略')
        args.pitch = 0
        args.auto_f0_adjust = False

    t0 = time.time()
    inp = os.path.abspath(args.input)
    ref = os.path.abspath(args.ref)
    out = os.path.abspath(args.out)
    if not os.path.isfile(inp):
        raise SystemExit('找不到输入音频：' + inp)
    if not os.path.isfile(ref):
        raise SystemExit('找不到参考音：' + ref)
    work = os.path.abspath(args.work_dir) if args.work_dir else os.path.splitext(out)[0] + '_work'
    try:
        os.makedirs(os.path.dirname(out), exist_ok=True)
        os.makedirs(work, exist_ok=True)
    except OSError as exc:
        raise SystemExit('无法创建翻唱输出或工作目录，请检查 out_dir 和写入权限：%s' % exc)

    # 高潮片段：调 chorus.py 自动找副歌（响度较满 + 旋律重复），覆盖 --start/--duration
    if args.chorus:
        cs = max(15.0, min(60.0, args.chorus_seconds)) if math.isfinite(args.chorus_seconds) else 30.0
        log('prep', '自动定位高潮片段（约 %.0f 秒）…' % cs)
        t_c = time.time()
        try:
            c_code, c_out, c_err = run([sys.executable, CHORUS_SCRIPT, '--input', inp, '--seconds', str(cs)], timeout=OPTIONAL_TIMEOUT)
        except Exception as e:
            c_code, c_out, c_err = 1, '', str(e)
        cm = re.search(r'^CHORUS_JSON:\s*(\{.*\})\s*$', c_out, re.M)
        ci = None
        if c_code == 0 and cm:
            try:
                ci = json.loads(cm.group(1))
                start, end, total = (float(ci[k]) for k in ('start', 'end', 'total'))
                if not (0 <= start < end <= total < math.inf and end - start >= 0.01):
                    raise ValueError('高潮时间范围无效')
            except (ValueError, TypeError, KeyError, OverflowError) as exc:
                c_err = str(exc)
                ci = None
        if ci:
            args.start = round(start, 2)
            args.duration = round(min(cs, end - start), 2)
            mm = lambda x: '%d:%02d' % (int(x) // 60, int(x) % 60)
            log('prep', '高潮片段：%s–%s（从 %.1f 秒起，共 %.1f 秒；原曲 %.1f 秒，检测用时 %.1f 秒）'
                % (mm(args.start), mm(args.start + args.duration), args.start, args.duration,
                   float(ci.get('total') or 0.0), time.time() - t_c))
            print('CHORUS: %.2f %.2f' % (args.start, args.start + args.duration), flush=True)
        else:
            log('prep', '高潮检测失败，改为从头取 %.0f 秒：%s' % (cs, ((c_err or c_out) or '').strip()[-200:]))
            args.start, args.duration = 0.0, cs
            print('CHORUS: %.2f %.2f' % (args.start, args.start + args.duration), flush=True)

    # 干声缓存：同一首歌 + 同一参考音 + 同样的换声参数 → 复用上次换好的干声和伴奏，跳过分离与换声（改混音参数直接重混）
    ckey = reuse_key(kind='cover', inp=file_sig(inp), ref=file_sig(ref),
                     start=round(args.start, 3), dur=round(args.duration, 3),
                     steps=args.steps, cfg=args.cfg_rate, pitch=args.pitch, sep=args.sep_model,
                     f0=bool(args.f0_condition), af0=bool(args.auto_f0_adjust),
                     dr=round(float(args.dereverb), 3), kb=bool(args.keep_backing),
                     pp=('pp2' if args.preprocess else False), fp16=bool(args.fp16))
    cdir = os.path.join(COVER_CACHE, 'dub', ckey)
    c_vc = os.path.join(cdir, 'vc.wav')
    c_acc = os.path.join(cdir, 'acc.wav')
    c_voc = os.path.join(cdir, 'voc.wav')
    meta_path = os.path.join(cdir, 'meta.json')
    meta = cache_meta(meta_path, (c_vc, c_acc, c_voc))
    c_lead = os.path.join(cdir, 'lead.wav')
    lead_raw = None
    if args.remix_only and meta is None:
        raise SystemExit('没有完整可读的干声缓存。请核对歌曲、音色、步数、CFG、移调、片段和预处理等换声设置，或去掉 remix_only 先唱一次')
    voc = None
    vc_wav = None
    acc = None
    no_acc = False
    dur = 0.0
    if meta is not None:
        log('cache', '命中干声缓存：复用上次换好的干声和伴奏（跳过转码、分离、换声）')
        vc_wav = c_vc
        acc = c_acc
        voc = c_voc
        no_acc = bool(meta['no_acc'])
        lead_raw = c_lead if os.path.isfile(c_lead) else None
    else:
        cacheable = True
        if not args.no_free:
            names = free_ollama()
            log('vram', '已让 Ollama 卸下显存：' + (', '.join(names) if names else '（无模型常驻）'))

        # 1. 规整成 44.1k 立体声 wav
        src_wav = os.path.join(work, 'source.wav')
        if args.start > 0 or args.duration > 0:
            log('prep', '转码并截取片段：从 %.1f 秒起，取 %.1f 秒' % (args.start, args.duration))
            to_wav(inp, src_wav, 2, args.start, args.duration)
        elif os.path.normcase(os.path.abspath(inp)) != os.path.normcase(os.path.abspath(src_wav)):
            log('prep', '转码为 44.1kHz 立体声 WAV…')
            to_wav(inp, src_wav, 2)
        else:
            log('prep', '输入就是工作目录里的 source.wav，跳过转码')
        dur = duration_of(src_wav)
        log('prep', '音频时长 %.1f 秒' % dur)

        # 2. demucs 分离
        sep_dir = os.path.join(work, 'sep')
        log('separate', 'demucs 分离人声与伴奏（模型 %s）…' % args.sep_model)
        t1 = time.time()
        sep_env = dict(os.environ)
        sep_env.update({'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1', 'PYTHONIOENCODING': 'utf-8'})
        code, so, se = run([SEEDVC_PY, '-m', 'demucs', '-n', args.sep_model, '--two-stems', 'vocals',
                            '-o', sep_dir, src_wav], cwd=SEEDVC_ROOT, timeout=3600, env=sep_env)
        if code != 0:
            raise RuntimeError('demucs 分离失败：' + (se or so)[-500:])
        stem = os.path.splitext(os.path.basename(src_wav))[0]
        voc = os.path.join(sep_dir, args.sep_model, stem, 'vocals.wav')
        acc = os.path.join(sep_dir, args.sep_model, stem, 'no_vocals.wav')
        if not (os.path.isfile(voc) and os.path.isfile(acc)):
            raise RuntimeError('demucs 没有产出 vocals.wav / no_vocals.wav')
        log('separate', '分离完成，用时 %.1f 秒' % (time.time() - t1))

        backing = None
        if args.keep_backing or args.preprocess:
            lead, bk = split_backing(voc, work)
            if not lead:
                cacheable = False
            if lead:
                voc = lead
                if args.keep_backing:
                    backing = bk
                elif args.preprocess:
                    log('separate', '干声预处理：和声已去掉，只用主唱轨换声')
        lead_raw = voc  # 未清理的原主唱（气口回混用）

        dr = float(args.dereverb)
        if args.preprocess and dr <= 0:
            dr = 0.35
        if dr > 0:
            log('convert', '换声前去混响（强度 %.2f）…' % dr)
            target = os.path.join(work, 'voc_dereverb.wav')
            voc = dereverb(voc, target, dr)
            cacheable = cacheable and voc == target

        if args.preprocess:
            log('convert', '干声预处理：降噪（强度 0.35）…')
            target = os.path.join(work, 'voc_denoise.wav')
            voc = denoise(voc, target, 0.35)
            cacheable = cacheable and voc == target

        acc_db = mean_volume_db(acc)
        if acc_db is not None and acc_db < -50.0:
            alt = find_accompaniment(inp)
            if alt:
                log('separate', '原曲里没检出伴奏，改用同目录的伴奏文件：%s' % os.path.basename(alt))
                to_wav(alt, acc, 2, args.start, args.duration)
            else:
                no_acc = True
                log('separate', '注意：这首歌是清唱素材，没检测到伴奏（伴奏轨 mean_volume %.1f dB），成品只会有人声。' % acc_db)
        acc_db = mean_volume_db(acc)

        if backing and os.path.isfile(backing):
            bed = os.path.join(work, 'bed.wav')
            try:
                code, mo, me = run([FFMPEG, '-y', '-hide_banner', '-loglevel', 'error',
                                    '-i', acc, '-i', backing,
                                    '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[m]',
                                    '-map', '[m]', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', bed], timeout=OPTIONAL_TIMEOUT)
            except Exception as exc:
                code, mo, me = 1, '', str(exc)
            if code == 0 and os.path.isfile(bed) and os.path.getsize(bed) > 44:
                acc = bed
                log('separate', '和声已并回伴奏底（只换主唱，和声保留原样）')
            else:
                cacheable = False
                log('separate', '和声并回伴奏失败，按无和声继续：' + (me or mo)[-200:])

        if args.pitch != 0 and not no_acc:
            shifted_acc = os.path.join(work, 'acc_pitch.wav')
            if shift_pitch_file(acc, shifted_acc, args.pitch):
                acc = shifted_acc
                log('mix', '伴奏（含保留和声）等量移调 %+d 半音，保持时长' % args.pitch)
            else:
                cacheable = False
                log('mix', '伴奏移调失败，按原调伴奏继续（人声和伴奏会差 %+d 半音）' % args.pitch)
        elif args.pitch != 0 and no_acc:
            log('mix', '清唱素材没有伴奏，移调只作用在人声')

        # 3. Seed-VC 换音色
        vc_dir = os.path.join(work, 'vc')
        os.makedirs(vc_dir, exist_ok=True)
        use_fp16 = bool(args.fp16)
        _avail = avail_commit_gb()
        if not use_fp16 and _avail is not None and _avail < LOW_COMMIT_GB:
            log('convert', '系统可用内存只剩 %.1f GB（低于 %.1f GB），先用 fp16 换声省内存' % (_avail, LOW_COMMIT_GB))
            use_fp16 = True
        log('convert', 'Seed-VC 换音色（steps=%d, cfg=%.2f, pitch=%d, %s）…' % (args.steps, args.cfg_rate, args.pitch, 'fp16' if use_fp16 else 'fp32'))
        t2 = time.time()
        env = dict(os.environ)
        env.update({'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1',
                    'PYTHONIOENCODING': 'utf-8', 'PYTHONUTF8': '1',
                    'PYTORCH_CUDA_ALLOC_CONF': 'expandable_segments:True'})

        def _call_seedvc(fp16_on):
            return run([SEEDVC_PY, SEEDVC_RUNNER,
                        '--source', voc, '--target', ref, '--output', vc_dir,
                        '--diffusion-steps', str(args.steps),
                        '--length-adjust', '1.0',
                        '--inference-cfg-rate', str(args.cfg_rate),
                        '--f0-condition', 'True' if args.f0_condition else 'False',
                        '--auto-f0-adjust', 'True' if args.auto_f0_adjust else 'False',
                        '--semi-tone-shift', str(args.pitch), '--fp16', 'True' if fp16_on else 'False'],
                       cwd=SEEDVC_ROOT, timeout=3600, env=env)

        code, so, se = _call_seedvc(use_fp16)
        if code != 0 and not use_fp16 and is_oom(se or so):
            log('convert', '换声时内存不足（CUDA out of memory），改用 fp16 重试一次…')
            use_fp16 = True
            code, so, se = _call_seedvc(True)
        if code != 0 and is_oom(se or so):
            _a = avail_commit_gb()
            raise RuntimeError('Seed-VC 换音色内存不足（CUDA out of memory，退出码 %d）。系统当前可用内存 %s。'
                               '建议：关掉些占内存的软件再重试，或只唱片段；把「低精度换声（fp16）」勾上也能省内存。'
                               % (code, ('%.1f GB' % _a) if _a is not None else '未知'))
        if code != 0 and (code & 0xFFFFFFFF) in (0xC0000005, 0xC0000409):
            _a = avail_commit_gb()
            raise RuntimeError('Seed-VC 进程崩溃（退出码 %d，访问冲突）。常见原因是显存不够：别的程序占着显卡'
                               '（ComfyUI、浏览器硬件加速等）时，模型加载阶段就会直接崩。系统当前可用内存 %s。'
                               '建议：先关掉占显存的程序再试，或只唱片段。' % (code, ('%.1f GB' % _a) if _a is not None else '未知'))
        if code != 0:
            raise RuntimeError('Seed-VC 失败（退出码 %d）：%s' % (code, (se or so)[-600:]))
        if use_fp16 and not args.fp16:
            cacheable = False
            log('convert', '（本次是 fp16 降级，不写干声缓存，免得混进 fp32 的缓存）')
        m = re.search(r'^Saved:\s*(.+\.wav)\s*$', so, re.M)
        if not m:
            raise RuntimeError('Seed-VC 没返回输出路径：' + so[-300:])
        vc_wav = m.group(1).strip()
        if not os.path.isfile(vc_wav):
            raise RuntimeError('Seed-VC 输出文件不存在：' + vc_wav)
        log('convert', '换音色完成，用时 %.1f 秒' % (time.time() - t2))

        # 写干声缓存（换好的干声 + 伴奏），下次同参数可直接重混
        try:
            if not cacheable:
                raise RuntimeError('本次不写干声缓存（预处理/和声降级，或 fp16 降级）')
            os.makedirs(cdir, exist_ok=True)
            try:
                os.remove(meta_path)
            except FileNotFoundError:
                pass
            pairs = [(vc_wav, c_vc), (acc, c_acc), (voc, c_voc)]
            if lead_raw and os.path.isfile(lead_raw):
                pairs.append((lead_raw, c_lead))
            for src, dst in pairs:
                shutil.copyfile(src, dst + '.tmp')
                os.replace(dst + '.tmp', dst)
            with open(meta_path + '.tmp', 'w', encoding='utf-8') as f:
                json.dump({'no_acc': bool(no_acc), 'dur': dur, 'steps': args.steps, 'cfg': args.cfg_rate,
                           'pitch': args.pitch, 'start': args.start, 'duration': args.duration,
                           'lead': bool(lead_raw and os.path.isfile(c_lead))}, f)
            os.replace(meta_path + '.tmp', meta_path)
            log('cache', '干声已缓存（改混音参数可直接重混）：%s' % ckey)
        except Exception as exc:
            log('cache', '干声缓存未写（不影响成品）：%s' % exc)

    # 4. 混回伴奏：先把换声干声做成「能贴进伴奏」的人声（对齐 → 暖化 EQ → 短混响空间），
    #    再按原曲里人声和伴奏的平衡定音量，最后和伴奏叠在一起、压限收尾。
    log('mix', '把新的人声混回伴奏…')
    t3 = time.time()
    # 时间对齐：换声后的人声相对原唱有没有偏移（正数 = 换声的晚了，要往前裁）
    align_ms = 0
    if args.auto_align and voc and os.path.isfile(voc):
        lag, why = estimate_lag_ms(voc, vc_wav)
        if lag and abs(lag) <= 400:
            align_ms = -lag
            log('mix', '对齐：换声后相对原唱偏移 %+d ms → 偏移量 %+d ms（%s）' % (lag, align_ms, why))
        else:
            log('mix', '对齐：%s → 保持原位' % why)
    vc_in = vc_wav
    if args.breath_remix:
        if lead_raw and os.path.isfile(lead_raw):
            try:
                bp, n_used, n_cand = breath_remix(vc_wav, lead_raw, align_ms, os.path.join(work, 'vc_breath.wav'))
            except Exception as exc:
                bp, n_used, n_cand = None, 0, 0
                log('mix', '气口回混失败，按原样混：%s' % exc)
            if bp:
                vc_in = bp
                log('mix', '气口回混：候选 %d 段，回混 %d 段（对齐已在此步完成）' % (n_cand, n_used))
            else:
                log('mix', '气口回混：没有可信的吸气段（候选 %d 段），按原样混' % n_cand)
        else:
            log('mix', '气口回混：没有未处理的原主唱轨（旧缓存或缺轨），跳过')

    # 4.1 人声链：对齐 → 暖化/去尖锐 EQ
    warm = max(0.0, min(1.5, float(args.warmth)))
    chain = []
    if vc_in == vc_wav:
        if align_ms > 0:
            chain.append('adelay=%d:all=1' % align_ms)
        elif align_ms < 0:
            chain.append('atrim=start=%.3f,asetpts=PTS-STARTPTS' % (-align_ms / 1000.0))
    chain.append('aresample=44100')
    chain.append('aformat=sample_fmts=fltp:channel_layouts=stereo')
    if warm > 0:
        # Seed-VC 换出来的干声偏薄偏亮（能量堆在 600~2500Hz，300Hz 以下的厚度少）：
        # 低架补一点中低频体（220Hz 以下 +3dB），压 1kHz 附近的硬感、2.8kHz 的刺和 6kHz 以上的毛刺。
        chain.extend([
            'highpass=f=80',
            'lowshelf=f=220:g=%.2f' % (3.0 * warm),
            'equalizer=f=1050:t=q:w=1.0:g=%.2f' % (-2.0 * warm),
            'equalizer=f=2800:t=q:w=1.0:g=%.2f' % (-2.5 * warm),
            'highshelf=f=6000:g=%.2f' % (-2.0 * warm),
        ])
    vc_eq = os.path.join(work, 'vc_eq.wav')
    code, mo, me = run([FFMPEG, '-y', '-hide_banner', '-loglevel', 'error', '-i', vc_in,
                        '-af', ','.join(chain), '-ar', '44100', '-ac', '2', '-c:a', 'pcm_f32le', vc_eq], timeout=1800)
    if code != 0 or not os.path.isfile(vc_eq):
        raise RuntimeError('ffmpeg 人声处理失败：' + (me or mo)[-400:])
    if warm > 0:
        log('mix', '暖化/去尖锐：强度 %.2f（中低频体 +%.1f dB @220Hz 低架，1.05kHz %.1f dB，2.8kHz %.1f dB，高频架 %.1f dB @6kHz）'
            % (warm, 3.0 * warm, -2.0 * warm, -2.5 * warm, -2.0 * warm))

    # 4.2 空间感：Seed-VC 的干声是贴耳、完全干的，伴奏却带着原曲的混响；直接叠会像飘在伴奏上面。
    #     补一层短混响（湿声按比例垫在干声下面），把人和伴奏揉进同一个空间里。
    vc_proc = vc_eq
    rv_mix = max(0.0, min(1.0, float(args.reverb_mix)))
    if rv_mix > 0:
        vc_rv = os.path.join(work, 'vc_space.wav')
        try:
            add_vocal_space(vc_eq, vc_rv, mix=rv_mix, seconds=float(args.reverb_seconds))
            vc_proc = vc_rv
            log('mix', '空间感：混响 %.2f 秒，湿声比干声低 %.1f dB（mix=%.2f）'
                % (float(args.reverb_seconds), -20.0 * math.log10(max(1e-6, rv_mix)), rv_mix))
        except Exception as exc:
            log('mix', '混响处理失败，按干声继续：%s' % exc)

    # 4.3 音量：以原曲里人声相对伴奏的平衡为基准（原唱比伴奏低/高多少，新的人声就跟着），再叠加 vocal_offset_db 微调。
    #     原曲人声特别小/特别大时把基准夹在 [-6, +4] LU 里，免得整首只剩伴奏或人声压过伴奏。
    voc_db = loudness_lufs(voc) if voc else None
    vc_db = loudness_lufs(vc_proc)
    acc_db = loudness_lufs(acc)
    offset_db = max(-12.0, min(6.0, float(args.vocal_offset_db)))
    ref_bal = None
    if voc_db is not None and acc_db is not None:
        ref_bal = voc_db - acc_db
    target_db = None
    if vc_db is not None:
        if acc_db is not None:
            base_bal = max(-6.0, min(4.0, ref_bal)) if ref_bal is not None else 0.0
            target_db = acc_db + base_bal + offset_db
        elif voc_db is not None:
            target_db = voc_db + 0.5
    gain_db = 0.0
    if vc_db is not None and target_db is not None:
        gain_db = max(-24.0, min(18.0, target_db - vc_db))
    log('mix', '人声响度(LUFS)：原唱 %s，伴奏 %s%s，换声并处理后 %s → 目标 %s（%s %+.1f dB）→ 补偿 %+.1f dB' % (
        ('%.1f' % voc_db) if voc_db is not None else '未知',
        ('%.1f' % acc_db) if acc_db is not None else '未知',
        ('（原曲人声相对伴奏 %+.1f，取 %+.1f）' % (ref_bal, max(-6.0, min(4.0, ref_bal)))) if ref_bal is not None else '',
        ('%.1f' % vc_db) if vc_db is not None else '未知',
        ('%.1f' % target_db) if target_db is not None else '未知',
        '原曲平衡微调' if ref_bal is not None else '相对伴奏', offset_db, gain_db))
    code, mo, me = run([FFMPEG, '-y', '-hide_banner', '-loglevel', 'error',
                        '-i', vc_proc, '-i', acc,
                        '-filter_complex',
                        '[0:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,'
                        'volume=%.2fdB[v];' % gain_db +
                        '[1:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a];'
                        '[v][a]amix=inputs=2:duration=longest:normalize=0[mix];'
                        '[mix]alimiter=limit=0.95:level=0:latency=1[out]',
                        '-map', '[out]', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', out], timeout=1800)
    if code != 0:
        raise RuntimeError('ffmpeg 混音失败：' + (me or mo)[-400:])
    if args.normalize_lufs and float(args.normalize_lufs) < 0:
        tgt = float(args.normalize_lufs)
        norm_tmp = out + '.norm.wav'
        try:
            code, no, ne = run([FFMPEG, '-y', '-hide_banner', '-loglevel', 'error', '-i', out,
                                '-af', 'loudnorm=I=%.1f:TP=-1.5:LRA=11' % tgt,
                                '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', norm_tmp], timeout=OPTIONAL_TIMEOUT)
            if code or not os.path.isfile(norm_tmp) or os.path.getsize(norm_tmp) <= 1024:
                raise RuntimeError((ne or no)[-200:] or '没有有效的归一化成品')
            os.replace(norm_tmp, out)
            log('mix', '响度归一：目标 %.1f LUFS' % tgt)
        except Exception as exc:
            log('mix', '响度归一失败（不影响成品）：%s' % exc)
            try:
                os.remove(norm_tmp)
            except OSError:
                pass
    log('mix', '混音完成，用时 %.1f 秒' % (time.time() - t3))

    if not args.keep_work:
        shutil.rmtree(work, ignore_errors=True)

    size = os.path.getsize(out)
    log('done', '成品：%s（%.1f MB，总用时 %.1f 秒）' % (out, size / 1048576.0, time.time() - t0))
    if no_acc:
        print('NO_ACCOMPANIMENT', flush=True)
    print('OUTPUT: ' + out, flush=True)


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        log('error', str(e))
        sys.exit(1)
