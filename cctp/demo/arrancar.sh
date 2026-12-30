#!/usr/bin/env bash
# Levanta la app de MicoPay en local, contra testnet, con "USDC desde otra red"
# encendido: PostgreSQL (Docker), backend, servicio de envios y web.
# No toca los servidores de MicoPay. Requisitos: Docker, Node 22 y las llaves de
# prueba (npm run llaves). Ver cctp/README.md.
set -euo pipefail
cd "$(dirname "$0")/.."
RAIZ="$(cd .. && pwd)"
ESCROW=CC3E43HJSIEE2ZLYRVARAK7FNEEV22QWD6ORNPPVDYZCQWJA2RWZFBT7
EMISOR=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
SAC=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
mkdir -p data

if ! docker start micopay-cctp-pg >/dev/null 2>&1; then
  docker run -d --name micopay-cctp-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=micopay_cctp \
    -p 127.0.0.1:55433:5432 postgres:16-alpine >/dev/null
fi
until docker exec micopay-cctp-pg pg_isready -q -U postgres; do sleep 1; done

# Una llave de plataforma desechable: el escrow ya esta desplegado y no la necesita.
PLATAFORMA="$(npx tsx demo/llave.ts plataforma)"

echo "Backend en http://localhost:3002"
(cd "$RAIZ/micopay/backend" && env PORT=3002 LISTEN_HOST=127.0.0.1 NODE_ENV=development \
  DATABASE_URL=postgresql://postgres:postgres@localhost:55433/micopay_cctp \
  MOCK_STELLAR=false STELLAR_NETWORK=TESTNET STELLAR_RPC_URL=https://soroban-testnet.stellar.org \
  PLATFORM_SECRET_KEY="$PLATAFORMA" JWT_SECRET=solo-demo-local-no-usar-en-produccion \
  SECRET_ENCRYPTION_KEY="$(printf '0%.0s' {1..64})" \
  ESCROW_ASSET=USDC ESCROW_CONTRACTS="USDC=$ESCROW" ESCROW_ASSET_ISSUERS="USDC=$EMISOR" \
  ESCROW_DECLINE_CONTRACT_IDS="$ESCROW" ESCROW_PAID_REPORT_CONTRACT_IDS="$ESCROW" \
  KYC_GATE_ENABLED=false EVENT_LISTENER_ENABLED=false ESCROW_RECONCILIATION_ENABLED=false \
  AUTH_RATE_LIMIT_MAX=200 TRADE_RATE_LIMIT_MAX=100 IP_RATE_LIMIT_MAX=500 \
  CORS_ALLOWED_ORIGINS=http://localhost:5181 npx tsx src/index.ts) > data/backend.log 2>&1 &
echo "Servicio de envios en http://localhost:3010"
npx tsx src/servicio.ts > data/servicio.log 2>&1 &
echo "App en http://localhost:5181"
(cd "$RAIZ/micopay/frontend" && env $(grep -h '^VITE_WALLETCONNECT_PROJECT_ID=' .env.testnet) VITE_DEFAULT_NETWORK=TESTNET VITE_API_URL=http://localhost:3002 \
  VITE_DEV_USDC_ISSUER="$EMISOR" VITE_ENABLE_EVM_FUNDING=true VITE_CCTP_SERVICE_URL=http://localhost:3010 \
  VITE_ESCROW_CATALOG_EXTRA="[{\"contract\":\"$ESCROW\",\"asset\":\"USDC\",\"issuer\":\"$EMISOR\",\"sac\":\"$SAC\",\"create\":true}]" \
  npx vite --mode development) > data/web.log 2>&1 &
trap 'kill $(jobs -p) 2>/dev/null' EXIT
echo "Registros en cctp/data/*.log. Ctrl+C para apagar."
wait
