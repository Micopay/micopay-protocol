#!/usr/bin/env bash
# Prueba deploy-mainnet.sh sin red ni fondos: `stellar` y `curl` se sustituyen
# por scripts que anotan cada llamada y devuelven respuestas fijas.
#
#   bash micopay/contracts/tests/deploy-mainnet.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CONTRACTS="$(cd "$HERE/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin"

ADMIN=GBJBANDW2HTOTULIDH4CWSIEXXSGVTJTR2IFEIRJCQDX3NXDP63KQ6DK
WALLET=GAWD45BR2N5RAWURAYLUWZIGPFVD6QR4SVU3ZGK3G3HUE7H5E3KSBVFA
USDC_SAC=CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75
CID=CDEPLOYEDTESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
WASM_CONTENT='wasm de prueba'
HASH="$(printf '%s' "$WASM_CONTENT" | sha256sum | cut -d' ' -f1)"

cat >"$WORK/bin/stellar" <<'EOF'
#!/usr/bin/env bash
echo "stellar $*" >>"$FAKE_LOG"
case "$1 $2" in
  "keys address") echo "$FAKE_ADMIN" ;;
  "contract fetch")
    while [ $# -gt 0 ]; do
      if [ "$1" = "--out-file" ]; then printf '%s' "$FAKE_FETCHED" >"$2"; fi
      shift
    done ;;
  "contract deploy") echo "$FAKE_CID" ;;
  "contract read")
    cat <<JSON
"""ledger_key_contract_instance""","{
  ""contract_instance"": {
    ""executable"": { ""wasm"": ""$FAKE_READ_HASH"" },
    ""storage"": [
      { ""key"": { ""vec"": [ { ""symbol"": ""Admin"" } ] }, ""val"": { ""address"": ""$FAKE_READ_ADMIN"" } },
      { ""key"": { ""vec"": [ { ""symbol"": ""PlatformWallet"" } ] }, ""val"": { ""address"": ""$FAKE_READ_WALLET"" } },
      { ""key"": { ""vec"": [ { ""symbol"": ""TokenId"" } ] }, ""val"": { ""address"": ""$FAKE_READ_TOKEN"" } }
    ]
  }
}",123,0
JSON
    ;;
  *) echo "stellar falso: llamada no esperada: $*" >&2; exit 9 ;;
esac
EOF
cat >"$WORK/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >>"$FAKE_LOG"
echo '{"account_id": "x", "balances": [{"asset_code": "USDC", "asset_issuer": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"}]}'
EOF
chmod +x "$WORK/bin/stellar" "$WORK/bin/curl"

FAILED=0
run() {
  # run <nombre> <codigo esperado> VAR=valor... : corre el script con el entorno base.
  local name="$1" expected="$2"
  shift 2
  : >"$WORK/log"
  set +e
  (
    cd "$CONTRACTS"
    env -i PATH="$WORK/bin:$PATH" HOME="$HOME" TMPDIR="$WORK" FAKE_LOG="$WORK/log" \
      FAKE_ADMIN="$ADMIN" FAKE_CID="$CID" FAKE_FETCHED="$WASM_CONTENT" \
      FAKE_READ_HASH="$HASH" FAKE_READ_ADMIN="$ADMIN" FAKE_READ_WALLET="$WALLET" FAKE_READ_TOKEN="$USDC_SAC" \
      "$@" bash deploy-mainnet.sh
  ) >"$WORK/out" 2>&1
  local code=$?
  set -e
  if { [ "$expected" = 0 ] && [ "$code" != 0 ]; } || { [ "$expected" != 0 ] && [ "$code" = 0 ]; }; then
    echo "FALLA $name: salida $code"; sed 's/^/    /' "$WORK/out"; FAILED=1; return 1
  fi
  echo "ok    $name"
}
expect_log() {
  if ! grep -qF -- "$2" "$WORK/log"; then echo "FALLA $1: falta en el registro: $2"; FAILED=1; fi
}
reject_log() {
  if grep -qE -- "$2" "$WORK/log"; then echo "FALLA $1: no debio llamar: $2"; FAILED=1; fi
}
expect_out() {
  if ! grep -qF -- "$2" "$WORK/out"; then echo "FALLA $1: falta en la salida: $2"; FAILED=1; fi
}

BASE=(NETWORK=PUBLIC TOKEN=USDC PLATFORM_WALLET="$WALLET" WASM_HASH="$HASH")

run "sin NETWORK se detiene" 1 TOKEN=USDC PLATFORM_WALLET="$WALLET" WASM_HASH="$HASH" || true
reject_log "sin NETWORK" 'stellar'

run "WASM_HASH incompleto se detiene" 1 NETWORK=PUBLIC TOKEN=USDC PLATFORM_WALLET="$WALLET" WASM_HASH=abc123 || true
reject_log "WASM_HASH incompleto" 'stellar'

run "por hash: no compila ni sube" 0 "${BASE[@]}" || true
expect_log "por hash" "stellar contract fetch --wasm-hash $HASH"
expect_log "por hash" "stellar contract deploy --wasm-hash $HASH"
expect_log "por hash" "Public Global Stellar Network ; September 2015"
expect_log "por hash" "--admin $ADMIN --token_id $USDC_SAC --platform_wallet $WALLET"
reject_log "por hash" 'contract (build|upload|install)|--wasm [^-]|Test SDF'
for what in "hash del WASM: ok" "admin: ok" "SAC del token: ok" "wallet de comisiones: ok"; do
  expect_out "por hash" "$what"
done

run "WASM descargado con otro hash: no despliega" 1 "${BASE[@]}" FAKE_FETCHED='otro wasm' || true
reject_log "otro hash" 'contract deploy'

for field in HASH:0000000000000000000000000000000000000000000000000000000000000000 \
             ADMIN:GDKKW2WSMQWZ63PIZBKDDBAAOBG5FP3TUHRYQ4U5RBKTFNESL5K5BJJK \
             TOKEN:CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA \
             WALLET:GBD4V322KREETWAVJXMYUJP6CIWFKBEYT6L4NAXTXLQ7XNY535QQEGMQ; do
  run "instancia con otro ${field%%:*} falla" 1 "${BASE[@]}" "FAKE_READ_${field%%:*}=${field#*:}" || true
  expect_out "otro ${field%%:*}" "NO COINCIDE"
done

run "en PUBLIC no se acepta la wallet caliente" 1 NETWORK=PUBLIC TOKEN=USDC WASM_HASH="$HASH" ALLOW_HOT_PLATFORM_WALLET=1 || true
reject_log "wallet caliente" 'contract (fetch|deploy)'

run "TESTNET con USDC sin el USDC de pruebas se detiene" 1 NETWORK=TESTNET TOKEN=USDC PLATFORM_WALLET="$WALLET" WASM_HASH="$HASH" || true
reject_log "testnet sin USDC" 'stellar'

if [ "$FAILED" = 1 ]; then echo "Hay fallas."; exit 1; fi
echo "Todas las pruebas pasaron."
