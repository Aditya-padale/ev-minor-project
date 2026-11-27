#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$ROOT_DIR/backend"
MODEL_PKL="$BACKEND_DIR/model/ev_charging_model.pkl"
STATIONS_CSV="$ROOT_DIR/data/ev_charging_stations.csv"

OPEN_BROWSER=false
for arg in "$@"; do
  case "$arg" in
    --open) OPEN_BROWSER=true ;;
    -h|--help)
      echo "Usage: ./run.sh [--open]"
      echo "  --open   Open http://localhost:5000 in your default browser once started"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg"
      echo "Usage: ./run.sh [--open]"
      exit 1
      ;;
  esac
done

# Pick an existing virtual environment if present, otherwise use system python3
PYTHON_BIN=""
for candidate in "$ROOT_DIR/.venv/bin/python3" "$ROOT_DIR/venv/bin/python3" "$BACKEND_DIR/venv/bin/python3"; do
  if [[ -x "$candidate" ]]; then
    PYTHON_BIN="$candidate"
    break
  fi
done

if [[ -z "$PYTHON_BIN" ]]; then
  if ! command -v python3 >/dev/null 2>&1; then
    echo "Error: python3 is not installed." >&2
    exit 1
  fi
  PYTHON_BIN="$(command -v python3)"
fi

# Verify required Python packages; create .venv and install if missing
if ! "$PYTHON_BIN" -c "import flask, flask_cors, pandas, numpy, sklearn, joblib" >/dev/null 2>&1; then
  echo "Installing Python dependencies into .venv..."
  python3 -m venv "$ROOT_DIR/.venv"
  PYTHON_BIN="$ROOT_DIR/.venv/bin/python3"
  "$PYTHON_BIN" -m pip install --upgrade pip
  "$PYTHON_BIN" -m pip install -r "$BACKEND_DIR/requirements.txt"
fi

# Train the ML model automatically on first run if ev_charging_model.pkl is missing
if [[ ! -f "$MODEL_PKL" ]]; then
  echo "ML model not found at $MODEL_PKL — training now..."
  "$PYTHON_BIN" "$BACKEND_DIR/model/train_model.py"
fi

if [[ ! -f "$STATIONS_CSV" ]]; then
  echo "Warning: $STATIONS_CSV not found. Run: $PYTHON_BIN $BACKEND_DIR/fetch_stations.py" >&2
fi

echo ""
echo "=================================================="
echo "  VOLTA — EV Charging Predictor & GPS Finder"
echo "  Open: http://localhost:5000"
echo "  (Use localhost so browser GPS permission works)"
echo "  Press Ctrl+C to stop"
echo "=================================================="
echo ""

if [[ "$OPEN_BROWSER" == true ]] && command -v xdg-open >/dev/null 2>&1; then
  (sleep 1.5 && xdg-open "http://localhost:5000" >/dev/null 2>&1) &
fi

cd "$BACKEND_DIR"
exec "$PYTHON_BIN" "$BACKEND_DIR/app.py"
