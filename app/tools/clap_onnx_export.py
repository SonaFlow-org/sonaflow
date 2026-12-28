"""Export the audio branch of a LAION CLAP checkpoint to ONNX.

Output (in --out):
  clap_audio.onnx     input_features [N, C, 1001, 64] float32 -> audio_embeds [N, 512] (L2-normalized);
                      C = 4 for fused checkpoints, 1 otherwise
  clap_frontend.npz   window [1024] and mel_filters [513, 64] for the numpy front end
  manifest.json       source repo/revision and sha256 of the files

Usage: python tools/clap_onnx_export.py --out DIR [--repo ID] [--model-dir DIR | --revision SHA]
Needs torch + transformers + onnx + onnxruntime (build stage / dev machine only).
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path



def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _resolve_model_dir(repo: str, model_dir: str | None, revision: str | None) -> tuple[Path, str]:
    if model_dir:
        return Path(model_dir), revision or "local"
    from huggingface_hub import snapshot_download
    d = snapshot_download(
        repo_id=repo,
        revision=revision,
        allow_patterns=["config.json", "preprocessor_config.json", "model.safetensors", "pytorch_model.bin"],
    )
    return Path(d), revision or Path(d).name


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--repo", default="laion/clap-htsat-fused")
    ap.add_argument("--model-dir")
    ap.add_argument("--revision")
    args = ap.parse_args()

    import numpy as np
    import torch
    from transformers import ClapFeatureExtractor, ClapModel

    src, revision = _resolve_model_dir(args.repo, args.model_dir, args.revision)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    fe = ClapFeatureExtractor.from_pretrained(str(src))
    model = ClapModel.from_pretrained(str(src)).eval()
    fusion = bool(getattr(model.config.audio_config, "enable_fusion", False))

    class AudioBranch(torch.nn.Module):
        def __init__(self, m):
            super().__init__()
            self.m = m

        def forward(self, input_features):
            # Fused: a batch of one window always runs the fusion branch (the HF
            # extractor forces is_longer=True when nothing in the batch is longer).
            is_longer = torch.ones((input_features.shape[0], 1), dtype=torch.bool)
            r = self.m.get_audio_features(input_features=input_features, is_longer=is_longer)
            t = r if isinstance(r, torch.Tensor) else getattr(r, "pooler_output", None)
            if t is None:
                t = r.audio_embeds
            return torch.nn.functional.normalize(t, dim=-1)

    branch = AudioBranch(model).eval()
    dummy = torch.randn(2, 4 if fusion else 1, 1001, 64)
    onnx_path = out / "clap_audio.onnx"
    with torch.no_grad():
        torch.onnx.export(
            branch, (dummy,), str(onnx_path),
            input_names=["input_features"], output_names=["audio_embeds"],
            dynamic_axes={"input_features": {0: "n"}, "audio_embeds": {0: "n"}},
            opset_version=17, dynamo=False,
        )

    # The exported graph must reproduce torch on this machine before it ships
    import onnxruntime as ort
    probe = torch.randn(3, 4 if fusion else 1, 1001, 64) * 20.0 - 40.0
    with torch.no_grad():
        want = branch(probe).numpy()
    got = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"]).run(None, {"input_features": probe.numpy()})[0]
    diff = float(np.abs(want - got).max())
    print(f"onnx vs torch max abs diff: {diff:.2e}")
    if diff > 1e-4:
        raise SystemExit(f"ONNX export does not match torch (max abs diff {diff})")

    window = np.hanning(fe.fft_window_size + 1)[:-1].astype(np.float64)
    filters = fe.mel_filters if fusion else fe.mel_filters_slaney
    np.savez(out / "clap_frontend.npz", window=window, mel_filters=np.asarray(filters, dtype=np.float64))

    files = ["clap_audio.onnx", "clap_frontend.npz"]
    manifest = {
        "source": args.repo,
        "fusion": fusion,
        "revision": revision,
        "sampling_rate": fe.sampling_rate,
        "hop_length": fe.hop_length,
        "n_fft": fe.fft_window_size,
        "max_samples": fe.nb_max_samples,
        "files": {f: _sha256(out / f) for f in files},
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
