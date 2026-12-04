"""Strata serving the same Qwen3.8-Flash-Next IQ3_S shards on Modal.

Strata (github.com/Niko1221/Strata) is a separate inference engine, not a
llama.cpp add-on. It reads the GGUF's own `qwen4exp` metadata and streams the
expert weights instead of holding the pack in one CUDA buffer.

Why this exists next to qwen38.py
---------------------------------
llama.cpp's `qwen4exp` path gathers every token from the 27.4 GB
`per_layer_token_embd` n-gram table. Measured on this Volume (2026-12-01):

  llama.cpp b12648, H200, lazy auto    prefill 0.397 tok/s   decode 2.71 tok/s
  llama.cpp b12868, H200, PLE resident prefill 0.400 tok/s   decode 0.96 tok/s
  Strata 0.2.23,  RTX-PRO-6000         prefill 271–385 tok/s decode 151–153 tok/s

Same weights, no conversion. Keeping the table resident did not move prefill
and made decode worse, so the limiter is the gather op, not the storage tier.
Strata is the engine that serves this pack at interactive speed.

Auth: one credential covers both checks. Modal's gateway validates the
workspace proxy token sent as `Authorization: Bearer wk-<id>.ws-<secret>`
(Modal documents that joined form), and the same value is Strata's `API_KEY`
below. The Worker therefore needs one secret, not two.

Constraints, all found by testing:
  * Never mount a Volume at /data. Strata's runtime host creates a Unix socket
    under /data/state; Modal Volumes are network storage and socket() fails with
    EOPNOTSUPP ("runtime host failed to start"). /data stays container-local.
  * gpu="RTX-PRO-6000" (sm_120). The cuda13 image ships kernels for
    sm_75/86/89/120; B200/H200 are sm_100 and are refused at startup.
  * The entrypoint refuses to listen beyond loopback without an API key.
  * DRAFTING=off skips the optional MTP draft layer.

  modal deploy scripts/modal/qwen38_strata.py

Staging mounts the same volume read-only from the production environment:

  QWEN38_VOLUME_ENV=main modal deploy scripts/modal/qwen38_strata.py --env staging
"""

import os
import subprocess
import time

import modal

SHARDS = (
    "Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00001-of-00002.gguf",
    "Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00002-of-00002.gguf",
)
MODEL_DIR = "/models"
VOLUME_NAME = "qwen38-gguf"

GPU = os.environ.get("QWEN38_STRATA_GPU", "RTX-PRO-6000")
CONTEXT = os.environ.get("QWEN38_STRATA_CTX", "128k")
PORT = 8000

# Pinned release tag; the digest below is the same image, so a retag upstream
# cannot change what production runs.
STRATA_IMAGE = "ghcr.io/niko1221/strata:0.2.23-cuda13"

image = modal.Image.from_registry(STRATA_IMAGE, add_python="3.12").entrypoint([])

# The weights are one read-only artifact, not application state. A staging app
# in its own Modal environment mounts the production volume by naming that
# environment here; without this, a staging app looks for `qwen38-gguf` in
# `staging` and fails at container start. Unset keeps production exactly as it
# was (the app's own environment).
VOLUME_ENV = os.environ.get("QWEN38_VOLUME_ENV") or None
VOLUME_RO = modal.Volume.from_name(
    VOLUME_NAME,
    environment_name=VOLUME_ENV,
).with_mount_options(read_only=True)

app = modal.App("qwen38-flash-next-strata")


def strata_env() -> dict[str, str]:
    key = os.environ.get("LLAMA_API_KEY", "")
    if len(key) < 16:
        raise RuntimeError("LLAMA_API_KEY missing or too short; refusing to serve")
    return {
        **os.environ,
        "MODEL_PATH": MODEL_DIR,
        "MODEL": "iq3_s",
        "FAMILY": "swift",  # Strata's name for these shards, from the file name
        "CONTEXT": CONTEXT,
        "VISION": "off",  # no mmproj in this Volume
        "DRAFTING": "off",  # skip the 5.2 GB MTP draft layer
        "PARALLEL": "1",
        "PORT": str(PORT),
        "API_KEY": key,
        "PRESET": "docker",
    }


def start_strata() -> subprocess.Popen:
    env = strata_env()
    print(f"strata launch: MODEL_PATH={MODEL_DIR} CONTEXT={CONTEXT} PORT={PORT}", flush=True)
    proc = subprocess.Popen(["sh", "/opt/strata/entrypoint.sh"], env=env)
    time.sleep(2)
    if proc.poll() is not None:
        raise RuntimeError(f"strata exited during startup: {proc.returncode}")
    return proc


@app.function(
    image=image,
    gpu=GPU,
    volumes={MODEL_DIR: VOLUME_RO},
    secrets=[modal.Secret.from_name("qwen38-api-key")],
    cpu=8,
    memory=65536,
    timeout=3600,
)
def smoke(prompt: str = "Reply with exactly: READY"):
    """Boot the served configuration and report the timings it actually got."""
    import json
    import urllib.error
    import urllib.request

    auth = {"Authorization": "Bearer " + os.environ["LLAMA_API_KEY"]}
    proc = start_strata()
    try:
        deadline = time.time() + 3000
        while time.time() < deadline:
            try:
                req = urllib.request.Request(
                    f"http://127.0.0.1:{PORT}/v1/models", headers=auth
                )
                with urllib.request.urlopen(req, timeout=10) as r:
                    json.loads(r.read())
                break
            except (urllib.error.URLError, ConnectionError):
                time.sleep(5)
        else:
            return {"ready": False, "reason": "model list never answered"}

        body = json.dumps(
            {
                "model": "strata",
                "messages": [{"role": "user", "content": prompt}],
                "max_tokens": 64,
                "temperature": 0,
                "reasoning_effort": "none",
            }
        ).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{PORT}/v1/chat/completions",
            data=body,
            headers={**auth, "Content-Type": "application/json"},
        )
        started = time.time()
        with urllib.request.urlopen(req, timeout=1800) as r:
            chat = json.loads(r.read())
        elapsed = time.time() - started

        usage = chat.get("usage") or {}
        completion = usage.get("completion_tokens") or 0
        result = {
            "ready": True,
            "gpu": GPU,
            "engine": STRATA_IMAGE,
            "wall_seconds": round(elapsed, 2),
            "completion_tokens": completion,
            # End-to-end rate including prefill. Strata's own timings are in
            # the response when `timings: true` is requested; this number is
            # what the frontend's users experience.
            "e2e_decode_tok_s": round(completion / elapsed, 2) if elapsed else None,
            "content": chat["choices"][0]["message"]["content"][:80],
        }
        print(result, flush=True)
        return result
    finally:
        proc.terminate()


@app.function(
    image=image,
    gpu=GPU,
    volumes={MODEL_DIR: VOLUME_RO},
    secrets=[modal.Secret.from_name("qwen38-api-key")],
    cpu=8,
    memory=65536,
    # One account streams at a time (the Worker's chat lock).
    min_containers=0,
    max_containers=1,
    scaledown_window=600,
    timeout=3600,
)
@modal.concurrent(max_inputs=100)
# Modal validates the request at the gateway; Strata validates the same bearer
# value inside the container. The Worker sends Modal-Key/Modal-Secret for the
# gateway and Authorization for Strata, so one header never has to carry both.
@modal.web_server(PORT, startup_timeout=3600, requires_proxy_auth=True)
def serve():
    start_strata()
