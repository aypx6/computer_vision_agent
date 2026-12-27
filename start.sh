#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"

if command -v python3.12 >/dev/null 2>&1; then
  PYTHON_BIN="python3.12"
elif command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN="python3"
else
  echo "Error: Python 3.10+ is required."
  exit 1
fi

if [ ! -d ".venv" ]; then
  echo "Creating virtual environment..."
  "$PYTHON_BIN" -m venv .venv
  .venv/bin/python -m pip install --upgrade pip
  if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
    echo "NVIDIA GPU detected — installing CUDA PyTorch..."
    .venv/bin/pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124
  else
    echo "Installing CPU PyTorch..."
    .venv/bin/pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
  fi
  .venv/bin/pip install -r requirements.txt -r requirements-vision.txt
fi

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
  cp .env.example .env
fi

if [ ! -f "frontend/dist/index.html" ]; then
  if command -v npm >/dev/null 2>&1; then
    echo "Building web studio UI..."
    npm --prefix frontend ci
    npm --prefix frontend run build
  else
    echo "Warning: frontend/dist is missing and npm is not installed."
  fi
fi

URL="http://${HOST}:${PORT}/"
echo ""
echo "Starting Object Finder at ${URL}"
echo "Note: First detection downloads AI models once (1-3 minutes depending on connection)."
echo "Press Ctrl+C to stop."
echo ""

if command -v xdg-open >/dev/null 2>&1; then
  (
    for _ in $(seq 1 30); do
      if .venv/bin/python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${PORT}/health', timeout=1)" >/dev/null 2>&1; then
        xdg-open "$URL" >/dev/null 2>&1 || true
        break
      fi
      sleep 1
    done
  ) &
fi

exec .venv/bin/uvicorn app.main:app --host "$HOST" --port "$PORT"
