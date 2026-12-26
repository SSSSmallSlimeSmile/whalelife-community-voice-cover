# -*- coding: utf-8 -*-
"""判断一首歌有没有人声歌词（过滤纯音乐/伴奏/无人声曲）。

用法：
    python lyric_check.py <audio> [--max-sec 80] [--lang auto]
输出一行 JSON：{"has_lyrics": true/false, "reason": "...", "chars": n, ...}

流程（比直接整曲听 Whisper 稳得多）：
  1. 用 ffmpeg 截开头一段（默认 80 秒）到临时 wav；
  2. 用 demucs 分出人声轨 vocals.wav（约 10~20 秒）；
  3. 算人声轨相对原混音的能量（纯音乐的人声轨几乎没能量）；
  4. 对「干净的人声轨」跑 Whisper（带 VAD，VAD 空就退回无 VAD + 剔除幻听套话），
     歌词字数够多才算有人声歌词。
需要 AstrBot 的 python（faster-whisper 在 C:\\Users\\2\\.astrbot\\data\\site-packages）；
demucs 用 seed-vc 的 venv（WHALELIFE_SING_PYTHON / WHALELIFE_SING_ROOT）。
"""
import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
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
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

def _find_asr_site():
    """带 faster_whisper 的 site-packages：优先 WHALELIFE_ASR_SITE，没配时自动找 AstrBot 默认安装目录。"""
    home = os.path.expanduser("~")
    for p in (
        os.environ.get("WHALELIFE_ASR_SITE") or "",
        os.path.join(home, ".astrbot", "data", "site-packages"),
        os.path.join(home, ".astrbot", "data", "site_packages"),
        os.path.join(home, "AstrBot", "data", "site-packages"),
    ):
        if p and os.path.isdir(os.path.join(p, "faster_whisper")):
            return p
    return os.environ.get("WHALELIFE_ASR_SITE") or ""


def _model_roots():
    """本地 Whisper 模型可能放的位置：先看配置/环境变量，再看 HuggingFace 默认缓存。"""
    roots = []
    env_root = os.environ.get("WHALELIFE_WHISPER_ROOT") or ""
    if env_root:
        roots.append(env_root)
    home = os.path.expanduser("~")
    if os.environ.get("HF_HUB_CACHE"):
        roots.append(os.environ["HF_HUB_CACHE"])
    if os.environ.get("HF_HOME"):
        roots.append(os.path.join(os.environ["HF_HOME"], "hub"))
    roots.append(os.path.join(home, ".cache", "huggingface", "hub"))
    seen = set()
    return [r for r in roots if r and not (r in seen or seen.add(r))]


SITE = _find_asr_site()
WHISPER_ROOT = os.environ.get("WHALELIFE_WHISPER_ROOT") or ""
MODEL_PREFER = "models--mobiuslabsgmbh--faster-whisper-large-v3-turbo"
SEEDVC_ROOT = os.environ.get("WHALELIFE_SING_ROOT") or (os.path.join(os.path.expanduser("~"), "seed-vc") if os.path.isdir(os.path.join(os.path.expanduser("~"), "seed-vc")) else "")
SEEDVC_PY = os.environ.get("WHALELIFE_SING_PYTHON") or os.path.join(SEEDVC_ROOT, ".venv", "Scripts", "python.exe")

# 纯音乐/噪声上 Whisper 最容易冒出来的套话（整段丢弃）
BOILER = re.compile(
    r"(感谢观看|感谢收看|谢谢观看|谢谢收看|谢谢大家|请不吝|点赞|订阅|转发|打赏|投币|收藏|字幕|"
    r"作詞|作词|作曲|編曲|编曲|编詞|编词|初音ミク|调教|混音|后期|"
    r"amara|明镜|点点栏目|优优独播|不吝|Девочка|Субтитры|DimaTorzok|"
    r"thanks? for watching|thank you|subscribe|like and subscribe|"
    r"www\.fema|fema\.gov|fema\.org|outro music|intro music|"
    r"we'?ll be right back|i'?m sorry|zither harp|"
    r"ご視聴|ありがとうございました|by bwd\d*|transcribed by|translation by|"
    r"english subtitles|captions by|♪|🎵|\(music\)|\[music\])", re.I)

KEEP_RE = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7afA-Za-z]")
TOKEN_RE = re.compile(r"[A-Za-z]+|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")


def find_ffmpeg():
    for c in (os.environ.get("WHALELIFE_FFMPEG"), "ffmpeg"):
        if c and (c == "ffmpeg" or os.path.isfile(c)):
            return c
    return "ffmpeg"


def find_model_dir():
    roots = _model_roots()
    for root in roots:
        cands = sorted(glob.glob(os.path.join(root, MODEL_PREFER, "snapshots", "*", "model.bin")))
        if cands:
            return os.path.dirname(cands[0])
    for root in roots:
        for pat in ("models--*faster-whisper*", "models--*whisper*"):
            cands = sorted(glob.glob(os.path.join(root, pat, "snapshots", "*", "model.bin")))
            if cands:
                return os.path.dirname(cands[0])
    raise RuntimeError("找不到本地 Whisper 模型（找过：%s）" % ("；".join(roots) or "（未配置目录）"))


def decode_audio(path, ffmpeg, max_sec=0):
    cmd = [ffmpeg, "-v", "error", "-i", path]
    if max_sec and max_sec > 0:
        cmd += ["-t", str(float(max_sec))]
    cmd += ["-ac", "1", "-ar", "16000", "-f", "f32le", "-"]
    p = subprocess.run(cmd, capture_output=True)
    if p.returncode != 0 and not p.stdout:
        raise RuntimeError("ffmpeg 解码失败：" + p.stderr.decode("utf-8", "replace")[-300:])
    import numpy as np
    return np.frombuffer(p.stdout, dtype=np.float32)


def lyric_chars(text):
    return len(KEEP_RE.findall(str(text or "")))


def _diverse(text):
    """有没有点信息量：剔除 yeah yeah yeah / dude dude... 这类一直重复的幻听段。"""
    toks = TOKEN_RE.findall(str(text or ""))
    if len(toks) < 2:
        return False
    uniq = len({t.lower() for t in toks})
    if len(toks) < 4:
        return uniq >= 2
    return uniq >= 4 and (uniq / float(len(toks))) >= 0.35


def separate_vocals(src, ffmpeg, max_sec, tmpdir):
    """截取前 max_sec 秒 → demucs 分人声轨；返回 (vocals.wav 路径, 原始截取时长)。"""
    cut = os.path.join(tmpdir, "cut.wav")
    p = subprocess.run([ffmpeg, "-y", "-v", "error", "-i", src, "-t", str(float(max_sec)),
                        "-ac", "2", "-ar", "44100", cut], capture_output=True)
    if p.returncode != 0 or not os.path.isfile(cut):
        raise RuntimeError("ffmpeg 截取失败：" + p.stderr.decode("utf-8", "replace")[-200:])
    env = dict(os.environ)
    env.update({"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "PYTHONIOENCODING": "utf-8"})
    proc = subprocess.run([SEEDVC_PY, "-m", "demucs", "-n", "htdemucs", "--two-stems", "vocals",
                           "-o", tmpdir, cut], cwd=SEEDVC_ROOT, capture_output=True, timeout=900, env=env)
    voc = os.path.join(tmpdir, "htdemucs", "cut", "vocals.wav")
    if proc.returncode != 0 or not os.path.isfile(voc):
        raise RuntimeError("demucs 分离失败：" + (proc.stderr or b"").decode("utf-8", "replace")[-200:])
    return voc, cut


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("--max-sec", type=float, default=80.0)
    ap.add_argument("--lang", default="auto")
    ap.add_argument("--model-dir", default=None)
    ap.add_argument("--no-sep", action="store_true", help="调试：不分离直接听原曲")
    args = ap.parse_args()

    t0 = time.time()
    if SITE and os.path.isdir(SITE) and SITE not in sys.path:
        sys.path.insert(0, SITE)
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    from faster_whisper import WhisperModel

    tmpdir = tempfile.mkdtemp(prefix="lyrchk_")
    try:
        ffmpeg = find_ffmpeg()
        # 第一步先看原曲解码是否正常
        try:
            _ = decode_audio(args.audio, ffmpeg, 1.0)
        except RuntimeError as exc:
            raise RuntimeError("原曲解码失败：" + str(exc)) from exc
        if args.no_sep:
            target = args.audio
            ratio_db = None
        else:
            target, cut = separate_vocals(args.audio, ffmpeg, args.max_sec, tmpdir)
            import numpy as np
            mix = decode_audio(cut, ffmpeg, 0)
            voc_a = decode_audio(target, ffmpeg, 0)
            n = min(len(mix), len(voc_a))
            rm = float(np.sqrt(np.mean(mix[:n] ** 2)) + 1e-9)
            rv = float(np.sqrt(np.mean(voc_a[:n] ** 2)) + 1e-9)
            ratio_db = round(20.0 * float(np.log10(rv / rm)), 1)
        audio = decode_audio(target, ffmpeg, 0)
        dur = len(audio) / 16000.0
        if dur < 1.0:
            print(json.dumps({"has_lyrics": False, "reason": "音频太短", "chars": 0,
                              "checked_sec": round(dur, 1), "seconds": round(time.time() - t0, 1)},
                             ensure_ascii=False))
            return
        model_dir = args.model_dir or find_model_dir()
        model = WhisperModel(model_dir, device="cpu", compute_type="int8", local_files_only=True)
        lang = None if str(args.lang or "auto").lower() in ("", "auto", "none") else args.lang

        def _transcribe(vad):
            segs, info = model.transcribe(audio, language=lang, beam_size=1, vad_filter=vad,
                                          condition_on_previous_text=False)
            rows = []
            for s in segs:
                t = str(s.text or "").strip()
                if t:
                    rows.append({"s": round(float(s.start), 1), "e": round(float(s.end), 1), "t": t})
            return rows, info

        rows, info = _transcribe(True)
        used_vad = True
        if not rows:
            rows, info = _transcribe(False)
            used_vad = False
        kept = []
        seen = set()
        for r in rows:
            t = r["t"]
            if BOILER.search(t):
                continue
            c = re.sub(r"[^\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7afA-Za-z]", "", t).lower()
            if len(c) < 2 or not _diverse(t):
                continue
            if c in seen:
                continue
            seen.add(c)
            kept.append(r)
        chars = sum(lyric_chars(r["t"]) for r in kept)
        speech_sec = sum(max(0.0, r["e"] - r["s"]) for r in kept)
        full_text = " ".join(r["t"] for r in kept)
        # 人声轨能量太低（比原曲低 22 dB 以上）说明基本没人声，纯音乐/伴奏
        weak_vocal = ratio_db is not None and ratio_db < -22.0
        has = bool(chars >= 10 and speech_sec >= 3.0 and not weak_vocal)
        reason = "ok" if has else ("人声轨能量太低" if weak_vocal else "没识别到歌词")
        payload = {
            "has_lyrics": has, "reason": reason, "chars": chars, "speech_sec": round(speech_sec, 1),
            "vocal_ratio_db": ratio_db, "checked_sec": round(dur, 1), "segments": len(kept),
            "raw_segments": len(rows), "used_vad": used_vad, "lang": getattr(info, "language", None),
            "text": full_text[:100], "seconds": round(time.time() - t0, 1),
        }
        print(json.dumps(payload, ensure_ascii=False), flush=True)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"has_lyrics": None, "error": "%s: %s" % (type(e).__name__, e)}, ensure_ascii=False))
        sys.exit(1)
