# -*- coding: utf-8 -*-
"""和声分离 helper：把已经分出来的人声再拆成「主唱」和「和声」（卡拉OK模型 UVR_MDXNET_KARA_2）。

单独起一个进程跑（audio_separator 会 import torch/onnxruntime，放在翻唱主进程里会拖累后面的 Seed-VC）。
stdout 输出：
    LEAD: <主唱 wav 路径>
    BACKING: <和声 wav 路径>      （模型没产出和声轨时不打这一行）
退出码：0 成功；2 没装 audio_separator；1 其它失败。
"""
import argparse
import os
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--model", default="UVR_MDXNET_KARA_2.onnx")
    ap.add_argument("--model-dir", default="")
    a = ap.parse_args()
    try:
        from audio_separator.separator import Separator
    except Exception as e:
        print("NO_SEPARATOR: %s" % e, flush=True)
        sys.exit(2)
    os.makedirs(a.out_dir, exist_ok=True)
    root = os.environ.get("WHALELIFE_SING_ROOT") or os.path.join(os.path.expanduser("~"), "seed-vc")
    model_dir = a.model_dir or os.environ.get("WHALELIFE_KARAOKE_DIR") or os.path.join(root, "models", "audio-separator")
    try:
        sep = Separator(model_file_dir=model_dir, output_dir=a.out_dir, output_format="WAV", log_level=40)
        sep.load_model(a.model)
        files = sep.separate(a.input)
    except Exception as e:
        print("ERROR: %s" % e, flush=True)
        sys.exit(1)
    lead = backing = ""
    for f in files or []:
        p = f if os.path.isabs(f) else os.path.join(a.out_dir, f)
        low = os.path.basename(p).lower()
        if "(vocals)" in low:
            lead = p
        elif "(instrumental)" in low:
            backing = p
    if lead:
        print("LEAD: " + lead, flush=True)
    if backing:
        print("BACKING: " + backing, flush=True)
    if not lead:
        print("ERROR: 和声模型没产出主唱轨", flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
