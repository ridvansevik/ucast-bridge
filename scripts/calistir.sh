#!/usr/bin/env bash
# SunGate (macOS / Linux): Node.js'i bulur (yoksa kurmayı önerir) ve scripts/sungate.js'i çalıştırır.
# Çift tıklanan mac-linux/Baslat.command / baslat.sh vb. bunu çağırır:  bash scripts/calistir.sh <komut>
cd "$(dirname "$0")/.." || exit 1
ROOT="$(pwd)"

# Çift tıklanınca PATH kısa olabilir: Homebrew, Volta, nvm gibi bilinen yerleri ekle
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.local/bin"
if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi

node_ok() {
  command -v node >/dev/null 2>&1 && node -e 'process.exit(+process.versions.node.split(".")[0]>=18?0:1)'
}

bekle() {
  # Pencere hemen kapanmasın, kullanıcı sonucu okuyabilsin
  if [ -t 0 ] && [ "${SUNGATE_BEKLEME:-1}" != "0" ]; then
    printf '\nKapatmak için Enter tuşuna basın… '
    read -r _
  fi
}

if ! node_ok; then
  echo "Node.js (18 veya üstü) bulunamadı. SunGate'in çalışması için gerekli (ücretsiz)."
  CMD=""
  if [ "$(uname)" = "Darwin" ]; then
    command -v brew >/dev/null 2>&1 && CMD="brew install node"
  elif command -v apt-get >/dev/null 2>&1; then CMD="sudo apt-get install -y nodejs npm"
  elif command -v dnf >/dev/null 2>&1; then CMD="sudo dnf install -y nodejs npm"
  elif command -v pacman >/dev/null 2>&1; then CMD="sudo pacman -S --noconfirm nodejs npm"
  elif command -v zypper >/dev/null 2>&1; then CMD="sudo zypper install -y nodejs npm"
  fi
  if [ -n "$CMD" ] && [ -t 0 ]; then
    printf '  Şimdi kurulsun mu? (%s) [E/h] ' "$CMD"
    read -r cevap
    case "$cevap" in
      h|H|hayir|hayır|n|N) ;;
      *) case "$CMD" in sudo*) echo "  Bilgisayarın şifresi istenebilir." ;; esac
         $CMD ;;
    esac
  fi
  if ! node_ok; then
    echo
    echo "  https://nodejs.org adresinden LTS sürümünü kurun, sonra bu dosyayı yeniden açın."
    [ "$(uname)" = "Darwin" ] && [ -z "$CMD" ] && echo "  (Ya da önce https://brew.sh ile Homebrew kurun; SunGate gerisini kendisi kurar.)"
    (open "https://nodejs.org" 2>/dev/null || xdg-open "https://nodejs.org" 2>/dev/null) >/dev/null 2>&1 &
    bekle
    exit 1
  fi
fi

node "$ROOT/scripts/sungate.js" "$@"
kod=$?
bekle
exit $kod
