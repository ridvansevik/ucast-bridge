#!/usr/bin/env bash
# SunGate Cast — macOS: başlat (eksikleri kendisi kurar). Çift tıklayın.
exec bash "$(cd "$(dirname "$0")/.." && pwd)/scripts/calistir.sh" baslat "$@"
