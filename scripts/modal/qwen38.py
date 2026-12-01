"""llama.cpp serving DavidAU's Qwen3.8-Flash-Next IQ3_S GGUF on Modal.

The production backend for proxyagent.rent. The Worker talks to it with three
env values that must not drift (wrangler secrets):

  LLAMA_SERVER_URL  https://peskycipher--qwen38-flash-next-serve.us-east.modal.run
  LLAMA_API_KEY     the llama-server --api-key, injected server-side only
  LLAMA_MODEL_ID    qwen38, which must equal --alias below

App name, function name and alias fix the URL. Changing any of them is a
frontend cutover, not a deploy.

  modal run scripts/modal/qwen38.py::probe     # image + device check, cheap GPU
  modal run scripts/modal/qwen38.py::download  # repair the Volume (idempotent)
  modal run scripts/modal/qwen38.py::smoke     # load, answer once, print timings
  modal deploy scripts/modal/qwen38.py         # serve

Why this engine configuration is not the obvious one
----------------------------------------------------
Measured on the deployed b12648 server (2026-12-01, H200, 128K ctx):

  prompt 57 tokens, prefill 0.397 tok/s, decode 2.71 tok/s

The GGUF's second shard is one 27.4 GB `per_layer_token_embd` tensor (a
per-layer n-gram lookup table). llama.cpp's default `--lazy-mode auto` streams
any tensor over 4 GiB from disk row by row, and every token gathers from it,
so inference is bounded by Volume read latency rather than the GPU. The tensor
fits in H200 VRAM next to shard 1, so `--lazy-mode off` plus an explicit
`-ot per_layer_token_embd=CUDA0` keeps it resident. That is the difference
between a disk-bound and a GPU-bound decode.

`--lazy-mode off` is the load-bearing flag: the loader returns the lazy CPU
buffer before it consults `--override-tensor`, so `-ot` alone does nothing.

Security posture
----------------
llama-server owns the authentication (`--api-key-file`, 0600, from the Modal
secret) because the Worker sends one `Authorization: Bearer` header and cannot
also carry a Modal proxy token. Around it the surface is closed: no WebUI, no
MCP proxy, no tools, no `/slots` (it echoes in-flight prompt text, which any
logged-in tenant can read through the Worker's passthrough), same-origin CORS
only, a bounded socket timeout, and no context shift (an over-long prompt
errors instead of being silently truncated).
"""

import os
import subprocess
import time

import modal

HF_REPO = (
    "DavidAU/Qwen3.8-Flash-Next-Abliterated-Uncensored-Turbo-Brilliance-50x-"
    "Reasoning-Instruct-GSQ-RCO-GGUF"
)
# Repository commit pinned at first download; a redeploy serves the same bytes.
HF_REVISION = "623b419bd443e6e76ec51ca4b95d951da93c6969"
SHARDS = (
    "Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00001-of-00002.gguf",
    "Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00002-of-00002.gguf",
)

# Must equal the Worker's LLAMA_MODEL_ID. llama.cpp rejects chat requests that
# omit `model` and answers "model not found" for any other value.
MODEL_ID = "qwen38"

MODEL_DIR = "/models"
VOLUME_NAME = "qwen38-gguf"

# H200 has 141 GB: ~80 GB of weights resident plus a 128K KV cache fits with
# room to spare. `modal billing rates` lists the alternatives; the Worker's
# price is derived from this GPU's rate in src/lib/pricing.ts.
GPU = os.environ.get("QWEN38_GPU", "H200")

# 128K of the model's 262K trained positions. The Worker trims prompts to
# ~24k characters, so this bounds cost rather than usability.
CTX = int(os.environ.get("QWEN38_CTX", "131072"))

# Keep the 27.4 GB per-layer table on the GPU. Set QWEN38_PLE_RESIDENT=0 to
# reproduce the streamed-from-disk behaviour for an A/B measurement.
PLE_RESIDENT = os.environ.get("QWEN38_PLE_RESIDENT", "1") == "1"

# llama.cpp release b12868 (commit 3e23348a) knows the `qwen4exp` architecture
# this GGUF declares. Release tarballs are upstream's CMake + GGML_CUDA=ON
# artifacts, so building from source here would cost ~20 minutes per image
# build and produce the same binary. The digest makes the download reproducible.
LLAMA_URL = (
    "https://github.com/ggml-org/llama.cpp/releases/download/b12868/"
    "llama-b12868-bin-ubuntu-cuda-12.8-x64.tar.gz"
)
LLAMA_SHA256 = "8785b4114cf59b113987be900fc330f795251555334fd0516033736ceb52dc08"

llama_image = (
    # glibc 2.39 satisfies the tarball's GLIBC_2.38 floor; the -runtime image
    # carries libcudart, libcublas and libcublasLt that libggml-cuda.so needs.
    modal.Image.from_registry(
        "nvidia/cuda:12.8.2-runtime-ubuntu24.04", add_python="3.12"
    )
    .apt_install(
        "curl",
        "ca-certificates",
        "libgomp1",
        "libzstd1",
        "libbrotli1",
        "libssl3t64",
    )
    .run_commands(
        "curl -fsSL -o /tmp/llama.tar.gz " + LLAMA_URL,
        f"echo '{LLAMA_SHA256}  /tmp/llama.tar.gz' | sha256sum -c -",
        "mkdir -p /opt/llama",
        "tar xzf /tmp/llama.tar.gz -C /opt/llama --strip-components=1",
        "/opt/llama/llama-server --version",
    )
)

download_image = modal.Image.debian_slim().pip_install("huggingface_hub[hf_transfer]")

VOLUME = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
VOLUME_RO = modal.Volume.from_name(VOLUME_NAME).with_mount_options(read_only=True)

app = modal.App("qwen38-flash-next")


def llama_args(ple_resident: bool) -> list[str]:
    """The one definition of how llama-server is invoked."""
    args = [
        "/opt/llama/llama-server",
        "-m", f"{MODEL_DIR}/{SHARDS[0]}",
        "--host", "0.0.0.0",
        "--port", "8000",
        "-ngl", "999",
        "-c", str(CTX),
        "-np", "1",
        "--jinja",
        "--alias", MODEL_ID,
        # Authentication and surface reduction.
        "--api-key-file", "/tmp/llama-api-key",
        "--no-ui",
        "--no-ui-mcp-proxy",
        "--no-slots",
        "--cors-origins", "localhost",
        "--timeout", "900",
        "--no-context-shift",
    ]
    if ple_resident:
        args += ["-lzm", "off", "-ot", "per_layer_token_embd=CUDA0"]
    else:
        args += ["-lzm", "auto"]
    return args


def write_key_file() -> None:
    """Materialise the Modal secret as the 0600 file llama-server reads.

    The key never appears on a command line (visible in `ps`) and is never
    written to the Volume.
    """
    key = os.environ.get("LLAMA_API_KEY", "")
    if len(key) < 16:
        raise RuntimeError("LLAMA_API_KEY missing or too short; refusing to serve")
    path = "/tmp/llama-api-key"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(key + "\n")


def start_server(ple_resident: bool) -> subprocess.Popen:
    write_key_file()
    cmd = llama_args(ple_resident)
    print(" ".join(cmd), flush=True)
    proc = subprocess.Popen(cmd)
    time.sleep(2)
    if proc.poll() is not None:
        raise RuntimeError(f"llama-server exited during startup: {proc.returncode}")
    return proc


@app.function(image=llama_image, gpu="A10G", timeout=600)
def probe():
    """Cheap check that the pinned binary runs and knows this architecture."""
    needle, found, carry = b"qwen4exp", False, b""
    with open("/opt/llama/llama-server", "rb") as f:
        while not found and (chunk := f.read(8 << 20)):
            found = needle in carry + chunk
            carry = chunk[-len(needle):]
    version = subprocess.run(
        ["/opt/llama/llama-server", "--version"], capture_output=True, text=True
    )
    result = {
        "qwen4exp_in_binary": found,
        "version": (version.stdout + version.stderr).strip().splitlines()[:2],
    }
    print(result, flush=True)
    return result


@app.function(
    image=download_image,
    volumes={MODEL_DIR: VOLUME},
    cpu=8,
    timeout=6 * 3600,
)
def download():
    """Fetch both shards into the Volume. Re-running repairs a partial copy.

    The repository is public; set HF_TOKEN in the container env to use a
    Hugging Face token against rate limits.
    """
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
    from huggingface_hub import hf_hub_download

    token = os.environ.get("HF_TOKEN") or None
    for name in SHARDS:
        path = hf_hub_download(
            HF_REPO, name, revision=HF_REVISION, local_dir=MODEL_DIR, token=token
        )
        print(f"{path}  {os.path.getsize(path) / 1e9:.2f} GB", flush=True)
    VOLUME.commit()


@app.function(
    image=llama_image,
    gpu=GPU,
    volumes={MODEL_DIR: VOLUME_RO},
    secrets=[modal.Secret.from_name("qwen38-api-key")],
    cpu=4,
    memory=32768,
    timeout=3600,
)
def smoke(prompt: str = "Reply with exactly: READY"):
    """Load the served configuration and report the timings it actually got."""
    import json
    import urllib.error
    import urllib.request

    auth = {"Authorization": "Bearer " + os.environ["LLAMA_API_KEY"]}
    proc = start_server(PLE_RESIDENT)
    try:
        deadline = time.time() + 3000
        while time.time() < deadline:
            try:
                req = urllib.request.Request(
                    "http://127.0.0.1:8000/health", headers=auth
                )
                with urllib.request.urlopen(req, timeout=5):
                    break
            except (urllib.error.URLError, ConnectionError):
                time.sleep(5)
        else:
            return {"ready": False, "reason": "health check never passed"}

        # llama-server returns 503 "Loading model" until weights are resident,
        # so readiness is the first successful /props, not the socket.
        for _ in range(600):
            try:
                req = urllib.request.Request(
                    "http://127.0.0.1:8000/props", headers=auth
                )
                with urllib.request.urlopen(req, timeout=60) as r:
                    props = json.loads(r.read())
                break
            except urllib.error.HTTPError:
                time.sleep(5)
        else:
            return {"ready": False, "reason": "props never became available"}

        req = urllib.request.Request(
            "http://127.0.0.1:8000/v1/chat/completions",
            data=json.dumps(
                {
                    "model": MODEL_ID,
                    "messages": [{"role": "user", "content": prompt}],
                    "max_tokens": 64,
                    "temperature": 0,
                }
            ).encode(),
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + os.environ["LLAMA_API_KEY"],
            },
        )
        with urllib.request.urlopen(req, timeout=1800) as r:
            chat = json.loads(r.read())

        result = {
            "ready": True,
            "gpu": GPU,
            "ple_resident": PLE_RESIDENT,
            "build_info": props.get("build_info"),
            "prefill_tok_s": round(chat["timings"]["prompt_per_second"], 2),
            "decode_tok_s": round(chat["timings"]["predicted_per_second"], 2),
            "content": chat["choices"][0]["message"]["content"][:80],
        }
        print(result, flush=True)
        return result
    finally:
        proc.terminate()


@app.function(
    image=llama_image,
    gpu=GPU,
    volumes={MODEL_DIR: VOLUME_RO},
    secrets=[modal.Secret.from_name("qwen38-api-key")],
    cpu=4,
    memory=32768,
    # One account streams at a time (the Worker's chat lock), so one container
    # is the whole concurrency requirement. The 600 s tail amortises a ~90 s
    # model load across a session instead of reloading between messages.
    min_containers=0,
    max_containers=1,
    scaledown_window=600,
    timeout=3600,
)
@modal.concurrent(max_inputs=100)
# This workspace blocks unauthenticated URLs, so Modal validates the request
# before it reaches the container. The Worker sends one `Authorization: Bearer`
# header; that token is the workspace proxy token (wk-…​.ws-…), which is also the
# value llama-server accepts, so both layers check the same credential.
@modal.web_server(8000, startup_timeout=3600, requires_proxy_auth=True)
def serve():
    start_server(PLE_RESIDENT)
