#!/usr/bin/env bash
# Permissionless keeper for KombatArena: rings the bell, calls knockouts and settles bouts.
# Every action is simulated first (eth_call) and only sent if it would succeed, so a run with
# nothing to do costs no gas. The key only pays gas; it has no special rights on the arena.
set -uo pipefail
: "${ARENA:?set ARENA}"; RPC_URL="${RPC_URL:-https://mainnet.base.org}"
if [ -z "${KEEPER_KEY:-}" ]; then echo "KEEPER_PRIVATE_KEY secret not set; nothing to do."; exit 0; fi
FROM=$(cast wallet address --private-key "$KEEPER_KEY")
LATEST=$(cast call "$ARENA" "latestBoutId()(uint256)" --rpc-url "$RPC_URL" | awk '{print $1}')
echo "keeper $FROM, arena $ARENA, latest bout $LATEST"
START=$(( LATEST > 5 ? LATEST - 5 : 1 ))
for id in $(seq "$START" "$LATEST"); do
  for fn in bell knockout settle; do
    if cast call "$ARENA" "$fn(uint256)" "$id" --from "$FROM" --rpc-url "$RPC_URL" >/dev/null 2>&1; then
      echo "bout $id: $fn"
      cast send "$ARENA" "$fn(uint256)" "$id" --private-key "$KEEPER_KEY" --rpc-url "$RPC_URL" --json | jq -r '"  tx " + .transactionHash + " status " + .status'
    fi
  done
done
