/**
 * Onstart script for dedicated instances — the byte-for-byte port of
 * ~/Projects/vast/onstartup.sh (the script vast.sh passes to
 * `vastai create instance --onstart`), with two server-side adaptations:
 *
 * 1. `allowed_hosts: ["*"]` instead of the fixed llama.proxyagent.rent:
 *    the Worker talks to the instance's public vast ip:port, and the host
 *    changes across rentals, so host pinning must be off (starlette-style
 *    fnmatch wildcard).
 * 2. API_KEY arrives as an `export` line prepended by provision.ts (the
 *    create API's env map is not trusted — the CLI's own --curl shows it
 *    empty) and is a per-instance random token, so the public endpoint is
 *    never unauthenticated.
 *
 * Everything else — CUDA 13.0 nvcc workaround, cublas .so symlinks, aria2
 * shard download, Strata setup, DavidAU sampler config, health wait — is the
 * production-proven original. HF_REPO / MODEL_FILES / SERVED_NAME come from
 * env (set by provision.ts per offered model); the rest is fixed.
 *
 * shortcut: single-repo Strata path — setup.py/quant/family flags and the
 * served alias are only verified for the DavidAU Qwen3.8 IQ3_S GGUF. Upgrade
 * when a second model family is actually offered for rental.
 */
export const ONSTARTUP_SCRIPT = `#!/bin/bash
# Strata for DavidAU IQ3_S on a vastai/llama-cpp instance.
# https://github.com/Niko1221/Strata/blob/main/docs/AI_SETUP.md
# Requires API_KEY (exported by the create flow). Optional CF_TUNNEL_TOKEN.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
LOG=/workspace/onstartup.log
mkdir -p /workspace
exec > >(tee -a "$LOG") 2>&1
echo "onstartup start $(date -Is)"
# Vast writes authorized_keys group-readable. sshd refuses it until this runs.
chmod 700 /root/.ssh 2>/dev/null || true
chmod 600 /root/.ssh/authorized_keys 2>/dev/null || true
chown -R root:root /root/.ssh 2>/dev/null || true

apt-get update -qq
apt-get install -y -qq git python3 python3-venv python3-pip curl ca-certificates \\
  build-essential aria2 cmake ninja-build psmisc
# Image nvcc may be CUDA 13.2.0/13.2.1, which Strata has seen emit wrong sm_120 answers.
# Install 13.0's compiler beside it; setup.sh picks the older one (#892, #968).
if [ ! -x /usr/local/cuda-13.0/bin/nvcc ]; then
  apt-get install -y -qq cuda-nvcc-13-0 || echo "cuda-nvcc-13-0 install failed"
fi
python3 - << 'PY'
from pathlib import Path
roots = list(Path("/usr/local").glob("cuda*"))
if Path("/usr/local/cuda").is_dir():
    roots.append(Path("/usr/local/cuda"))
for root in roots:
    lib = root / "targets/x86_64-linux/lib"
    if not lib.is_dir():
        continue
    for p in lib.glob("lib*.so.*"):
        dest = lib / (p.name.split(".so.", 1)[0] + ".so")
        if not dest.exists():
            dest.symlink_to(p.name)
PY

# The llama-cpp image may already own 8080. Strata is the server we want.
if command -v fuser >/dev/null 2>&1; then
  fuser -k 8080/tcp || true
fi
pkill -f 'llama-server|llama-cli' || true
sleep 1

# Per-model values are exported by the provisioner (provision.ts) from the
# offered_models row; the defaults are the original DavidAU deployment.
export SERVED_NAME="\${MODEL_NAME:-Qwen3.8-Flash-Next Abliterated Uncensored Turbo Brilliance}"
BASE="\${HF_REPO:+https://huggingface.co/\$HF_REPO/resolve/main}"
BASE="\${BASE:-https://huggingface.co/DavidAU/Qwen3.8-Flash-Next-Abliterated-Uncensored-Turbo-Brilliance-50x-Reasoning-Instruct-GSQ-RCO-GGUF/resolve/main}"
mkdir -p /workspace/gguf /opt
if [ ! -d /opt/Strata/.git ]; then
  git clone --depth 1 https://github.com/Niko1221/Strata.git /opt/Strata
fi
cd /opt/Strata

for name in \${MODEL_FILES:-Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00001-of-00002.gguf Qwen3.8-Flash-Next-GSQ-RCO-abliterated-IQ3_S-00002-of-00002.gguf}
do
  aria2c -x 16 -s 16 -c --file-allocation=none --auto-file-renaming=false \\
    -d /workspace/gguf -o "$name" "$BASE/$name"
done

# --gguf-dir accepts a shard whose name contains IQ3_S (setup.py gguf_dir_shards).
# --yes leaves the experimental speed projection off.
# --vision no: text serve path. Unset reasoning_effort keeps the template's xhigh sentence.
#
# Context and concurrency. 262144 is the native max, but it costs expert-cache
# VRAM for the whole context whether or not a request reaches it: Strata charges
# ~0.56 GiB per slot at 32K and ~0.95 GiB per slot at 262K with KV streaming, and
# that memory is what decode reads the experts from. The provisioner passes the
# model's captured context (RENTAL_CONTEXT); the fallback matches the built-in
# catalog's 262144 so an unconfigured model keeps its native window.
#
# RENTAL_PARALLEL defaults to 1. A dedicated rental serves ONE account (the
# chat route holds a single stream per user), so extra slots only help that
# user's overlapping requests, and Strata recommends more than one only where
# the expert cache still holds half the model's experts beside the slots.
RENTAL_CONTEXT="\${RENTAL_CONTEXT:-262144}"
export RENTAL_PARALLEL="\${RENTAL_PARALLEL:-1}"
./setup.sh --yes --family qwen --model IQ3_S --context "$RENTAL_CONTEXT" --vision no \\
  --no-browser --gpu 0 --gguf-dir /workspace/gguf --data-dir /workspace/Strata-data \\
  --host 0.0.0.0 --api-key "\${API_KEY:?API_KEY required}" --port 8080 --no-start \\
  --experimental-speed-projection off

python3 - <<'PY'
import json
import os
from pathlib import Path
# The alias must match what the chat proxy sends as the model name: the launch
# exports MODEL_NAME from the offered model, so an admin-added model answers to
# its own name instead of the built-in one.
name = os.environ.get("SERVED_NAME") or "Qwen3.8-Flash-Next Abliterated Uncensored Turbo Brilliance"
paths = list(Path("/opt/Strata").glob("strata-iq3_s.json"))
paths += list(Path("/workspace/Strata-data/config").glob("strata-iq3_s.json"))
if not paths:
    raise SystemExit("strata-iq3_s.json not written")
cfg_path = paths[0]
cfg = json.loads(cfg_path.read_text())
cfg["model_name"] = name
cfg["aliases"] = [name]
cfg["fit_max_tokens"] = True
cfg["reasoning_budget_tokens"] = 32768
# Slots: Strata reads "parallel" from the model config (--batch/--slots alias).
# Left at 1 unless the owner asked for more; see the launch comment.
cfg["parallel"] = int(os.environ.get("RENTAL_PARALLEL", "1"))
# Dedicated instances are reached at the vast ip:port, which changes per
# rental — pin the host would lock the Worker out. Wildcard + API key instead.
cfg["allowed_hosts"] = ["*"]
cfg.pop("reasoning_effort", None)
cfg["sampling"] = {
    "temperature": 1.0,
    "top_k": 64,
    "top_p": 0.95,
    "presence_penalty": 0.0,
    "repetition_penalty": 1.0,
}
cfg_path.write_text(json.dumps(cfg, indent=1) + "\\n")
shared = Path(str(cfg_path).removesuffix(".json") + ".shared-settings.json")
# One Strata completion limit, so reasoning and answer share 32K.
shared.write_text(json.dumps({
    "max_tokens": 32768,
    "reasoning_budget_tokens": 32768,
}) + "\\n")
print("patched", cfg_path)
PY

if [ ! -x ./run-iq3_s.sh ]; then
  echo "run-iq3_s.sh missing" >&2
  exit 1
fi
if ! curl -fsS http://127.0.0.1:8080/health >/dev/null 2>&1; then
  nohup ./run-iq3_s.sh > /workspace/strata.log 2>&1 &
  echo "strata pid $!"
fi

for i in $(seq 1 180); do
  if curl -fsS http://127.0.0.1:8080/health >/dev/null 2>&1; then
    echo "health ok after \${i}0s"
    break
  fi
  sleep 10
done
curl -fsS http://127.0.0.1:8080/health | head -c 500 || echo "health not ready"
echo

# What the engine actually runs with. --context is the total window and --parallel
# divides it, so a raised slot count can silently shrink each conversation. Print
# both from the server itself; a flag Strata ignored shows up here, not in chat.
curl -fsS -H "Authorization: Bearer \${API_KEY}" http://127.0.0.1:8080/props \\
  | python3 -c 'import json,sys
p = json.load(sys.stdin)
g = p.get("default_generation_settings") or {}
print("effective context", g.get("n_ctx"), "slots", p.get("total_slots"))' \\
  || echo "props unreadable; check /workspace/strata.log"

if [ -n "\${CF_TUNNEL_TOKEN:-}" ]; then
  if [ ! -x /usr/local/bin/cloudflared ]; then
    curl -fsSL -o /usr/local/bin/cloudflared \\
      https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
    chmod 755 /usr/local/bin/cloudflared
  fi
  if ! pgrep -f 'cloudflared tunnel' >/dev/null 2>&1; then
    nohup /usr/local/bin/cloudflared tunnel --no-autoupdate --protocol http2 run --token "$CF_TUNNEL_TOKEN" \\
      > /workspace/cloudflared.log 2>&1 &
    echo "cloudflared pid $!"
  fi
fi
echo "onstartup handed off $(date -Is)"`;
