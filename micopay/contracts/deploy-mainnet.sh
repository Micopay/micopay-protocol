#!/usr/bin/env bash
# Despliega una instancia del escrow. Cada instancia bloquea un solo token (se
# fija en el constructor), asi que hay una por activo. La red va siempre
# explicita:
#
#   NETWORK=PUBLIC WASM_HASH=<sha256> PLATFORM_WALLET=G... TOKEN=USDC bash deploy-mainnet.sh
#   NETWORK=PUBLIC WASM_HASH=<sha256> PLATFORM_WALLET=G... TOKEN=XLM  bash deploy-mainnet.sh
#
# Con WASM_HASH el script NO compila ni sube nada: usa el WASM que ya esta en
# la red con ese hash (el de las instancias que ya existen), comprueba que lo
# que descarga tiene exactamente ese hash y despliega con `--wasm-hash`. Sin
# WASM_HASH compila `escrow/` y sube el resultado (ensayos).
#
# Al final lee la instancia nueva y compara cuatro valores: hash completo del
# WASM, admin, SAC del token y wallet de comisiones. Si alguno no coincide, el
# script falla y la instancia NO se registra en ningun lado.
#
# Dos cuentas distintas:
#   - SOURCE (alias del CLI): despliega y queda como admin. Su llave tambien
#     vive en el backend.
#   - PLATFORM_WALLET (solo la direccion publica G...): recibe la comision en
#     cada release. Su llave se crea y se guarda fuera de linea; este script
#     nunca la pide. Ver MAINNET.md para el orden de los pasos.
#
# Requisitos:
#   - Llave de SOURCE en el CLI de stellar, con XLM para el despliegue.
#   - PLATFORM_WALLET ya existe en la red y, para TOKEN=USDC, ya tiene la
#     trustline de USDC (la firma la llave fria).
#   - Ejecutar desde micopay/contracts.
#
# Ensayo en testnet: NETWORK=TESTNET, con USDC_ASSET y USDC_SAC del USDC de
# pruebas si TOKEN=USDC. ALLOW_HOT_PLATFORM_WALLET=1 (sin PLATFORM_WALLET) manda
# la comision a SOURCE; solo para ensayos en testnet.
#
# Pasos:
#   1. revisar PLATFORM_WALLET (formato, cuenta en Horizon, trustline de USDC)
#   2. desplegar (por hash, o build + upload) con admin, token y platform_wallet
#   3. leer la instancia y comparar los cuatro valores
set -euo pipefail

TOKEN="${TOKEN:-USDC}"
SOURCE="${SOURCE:-micopay-platform-mainnet}"
NETWORK="${NETWORK:-}"

case "$NETWORK" in
  PUBLIC)
    RPC_URL="${RPC_URL:-https://mainnet.sorobanrpc.com}"
    PASSPHRASE="${PASSPHRASE:-Public Global Stellar Network ; September 2015}"
    HORIZON="${HORIZON:-https://horizon.stellar.org}"
    USDC_ASSET="${USDC_ASSET:-USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN}"
    # SACs en mainnet, derivados con Asset(...).contractId(Networks.PUBLIC). El
    # de USDC se verifico en cadena el 2026-10-07 (ejecutable = Stellar Asset).
    USDC_SAC="${USDC_SAC:-CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75}"
    XLM_SAC="${XLM_SAC:-CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA}"
    ;;
  TESTNET)
    RPC_URL="${RPC_URL:-https://soroban-testnet.stellar.org}"
    PASSPHRASE="${PASSPHRASE:-Test SDF Network ; September 2015}"
    HORIZON="${HORIZON:-https://horizon-testnet.stellar.org}"
    # El USDC de testnet es un activo de pruebas (TESTNET.md): sin default.
    USDC_ASSET="${USDC_ASSET:-}"
    USDC_SAC="${USDC_SAC:-}"
    XLM_SAC="${XLM_SAC:-CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC}"
    ;;
  *)
    echo "NETWORK debe ser PUBLIC o TESTNET, y va explicita." >&2
    exit 1
    ;;
esac

case "$TOKEN" in
  USDC) TOKEN_SAC="$USDC_SAC" ;;
  XLM)  TOKEN_SAC="$XLM_SAC" ;;
  *) echo "TOKEN debe ser USDC o XLM" >&2; exit 1 ;;
esac
if [ -z "$TOKEN_SAC" ] || { [ "$TOKEN" = "USDC" ] && [ -z "$USDC_ASSET" ]; }; then
  echo "En TESTNET, TOKEN=USDC necesita USDC_ASSET y USDC_SAC del USDC de pruebas." >&2
  exit 1
fi

WASM_HASH="${WASM_HASH:-}"
if [ -n "$WASM_HASH" ] && ! [[ "$WASM_HASH" =~ ^[0-9a-f]{64}$ ]]; then
  echo "WASM_HASH debe ser el sha256 completo en hexadecimal (64 caracteres): $WASM_HASH" >&2
  exit 1
fi

NET=(--rpc-url "$RPC_URL" --network-passphrase "$PASSPHRASE")
ADMIN="$(stellar keys address "$SOURCE")"

HOT_WALLET=0
if [ -z "${PLATFORM_WALLET:-}" ]; then
  if [ "${ALLOW_HOT_PLATFORM_WALLET:-}" = "1" ] && [ "$NETWORK" = "TESTNET" ]; then
    HOT_WALLET=1
    PLATFORM_WALLET="$ADMIN"
    echo "AVISO: ALLOW_HOT_PLATFORM_WALLET=1, la comision llega a SOURCE ($ADMIN). Solo para ensayos en testnet." >&2
  else
    cat >&2 <<EOF
Falta PLATFORM_WALLET: la direccion publica (G...) de la cuenta que recibe la
comision. Debe ser una cuenta distinta de SOURCE, creada fuera de linea (ver
MAINNET.md). Para ensayar en testnet con SOURCE como wallet de plataforma:
NETWORK=TESTNET ALLOW_HOT_PLATFORM_WALLET=1.
EOF
    exit 1
  fi
fi

echo "Red: $NETWORK · admin: $ADMIN · wallet de plataforma: $PLATFORM_WALLET · token: $TOKEN ($TOKEN_SAC)"

echo "1/3 Revisando la wallet de plataforma…"
if ! [[ "$PLATFORM_WALLET" =~ ^G[A-Z2-7]{55}$ ]]; then
  echo "PLATFORM_WALLET no parece una llave publica de Stellar (56 caracteres, empieza con G): $PLATFORM_WALLET" >&2
  exit 1
fi
ACCOUNT_JSON="$(curl -s "$HORIZON/accounts/$PLATFORM_WALLET")"
if ! grep -q '"account_id"' <<<"$ACCOUNT_JSON"; then
  echo "PLATFORM_WALLET no existe en $HORIZON. Hay que crearla y fondearla antes." >&2
  exit 1
fi
echo "    la cuenta existe"

if [ "$TOKEN" = "USDC" ]; then
  # Se busca el CODIGO y el EMISOR juntos: cualquiera puede emitir un "USDC".
  if tr -d ' \n' <<<"$ACCOUNT_JSON" \
      | grep -q "\"asset_code\":\"${USDC_ASSET%%:*}\",\"asset_issuer\":\"${USDC_ASSET#*:}\""; then
    echo "    trustline de $USDC_ASSET: ok"
  elif [ "$HOT_WALLET" = "1" ]; then
    stellar tx new change-trust --source "$SOURCE" --line "$USDC_ASSET" "${NET[@]}"
  else
    cat >&2 <<EOF
PLATFORM_WALLET no tiene trustline a $USDC_ASSET.
La trustline la firma la llave fria de PLATFORM_WALLET, fuera de este script.
Agregala y vuelve a correrlo.
EOF
    exit 1
  fi
fi

CONSTRUCTOR=(-- --admin "$ADMIN" --token_id "$TOKEN_SAC" --platform_wallet "$PLATFORM_WALLET")
if [ -n "$WASM_HASH" ]; then
  echo "2/3 Despliegue por hash (sin compilar ni subir)…"
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  # Si el WASM no esta en esta red, fetch falla y el script se detiene aqui.
  stellar contract fetch --wasm-hash "$WASM_HASH" --out-file "$WORK/escrow.wasm" "${NET[@]}"
  FETCHED="$(sha256sum <"$WORK/escrow.wasm" | cut -d' ' -f1)"
  if [ "$FETCHED" != "$WASM_HASH" ]; then
    echo "El WASM descargado tiene otro hash ($FETCHED), no $WASM_HASH. No se despliega." >&2
    exit 1
  fi
  echo "    WASM en la red: $WASM_HASH"
  EXPECTED_HASH="$WASM_HASH"
  CONTRACT_ID="$(stellar contract deploy --wasm-hash "$WASM_HASH" \
    --source "$SOURCE" "${NET[@]}" "${CONSTRUCTOR[@]}")"
else
  echo "2/3 Build, upload y deploy atomico…"
  (cd escrow && stellar contract build)
  WASM_FILE=escrow/target/wasm32v1-none/release/micopay_escrow.wasm
  EXPECTED_HASH="$(sha256sum <"$WASM_FILE" | cut -d' ' -f1)"
  CONTRACT_ID="$(stellar contract deploy --wasm "$WASM_FILE" \
    --source "$SOURCE" "${NET[@]}" "${CONSTRUCTOR[@]}")"
fi
echo "    contrato: $CONTRACT_ID"

echo "3/3 Leyendo la instancia…"
# La instancia guarda el hash del WASM y lo que fijo el constructor.
INSTANCE="$(stellar contract read --id "$CONTRACT_ID" --durability persistent \
  --key-xdr AAAAFA== --output json "${NET[@]}" | tr -d '"\n\r ')"
instance_value() {
  grep -oE "symbol:$1\}\]\},val:\{address:[A-Z0-9]{56}" <<<"$INSTANCE" | grep -oE '[A-Z0-9]{56}$' || true
}
GOT_HASH="$(grep -oE 'wasm:[0-9a-f]{64}' <<<"$INSTANCE" | cut -d: -f2 || true)"
GOT_ADMIN="$(instance_value Admin)"
GOT_TOKEN="$(instance_value TokenId)"
GOT_WALLET="$(instance_value PlatformWallet)"

MISMATCH=0
check() {
  if [ "$2" = "$3" ]; then
    echo "    $1: ok ($2)"
  else
    echo "    $1: NO COINCIDE (esperado $2, en cadena ${3:-vacio})" >&2
    MISMATCH=1
  fi
}
check "hash del WASM" "$EXPECTED_HASH" "$GOT_HASH"
check "admin" "$ADMIN" "$GOT_ADMIN"
check "SAC del token" "$TOKEN_SAC" "$GOT_TOKEN"
check "wallet de comisiones" "$PLATFORM_WALLET" "$GOT_WALLET"
if [ "$MISMATCH" = "1" ]; then
  echo "La instancia $CONTRACT_ID no es la esperada. No la registres en ningun lado." >&2
  exit 1
fi

cat <<EOF

Listo. Siguiente, en este orden:
  1. PR que agrega la instancia a frontend/escrow-contracts.json ($NETWORK, $TOKEN)
     y a MAINNET.md o TESTNET.md.
  2. ESCROW_CONTRACTS=...,$TOKEN=$CONTRACT_ID en la task definition, y decline
     solo para esta instancia: ESCROW_DECLINE_CONTRACT_IDS=...,$CONTRACT_ID
EOF
