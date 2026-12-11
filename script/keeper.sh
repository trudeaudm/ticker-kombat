#!/usr/bin/env bash
# Permissionless keeper for KombatArena: rings the bell, calls knockouts and settles bouts.
# Every action is simulated first (eth_call) and only sent if it would succeed, so a run with
# nothing to do costs no gas. The key only pays gas; it has no special rights on the arena.
set -uo pipefail
: "${ARENA:?set ARENA}"; RPC_URL="${RPC_URL:-https://mainnet.base.org}"
# Base Builder Code bc_td3eycyx (ERC-8021 suffix on the calldata, see keeper/builder.js); BUILDER_SUFFIX=off sends without it.
SFX="${BUILDER_SUFFIX:-62635f74643365796379780b0080218021802180218021802180218021}"; [ "$SFX" = off ] && SFX=""
if [ -n "${KEEPER_KEY:-}" ]; then FROM=$(cast wallet address --private-key "$KEEPER_KEY")
else FROM=0x000000000000000000000000000000000000dEaD; echo "KEEPER_PRIVATE_KEY not set: dry run, nothing will be sent."; fi
LATEST=$(cast call "$ARENA" "latestBoutId()(uint256)" --rpc-url "$RPC_URL" | awk '{print $1}')
echo "keeper $FROM, arena $ARENA, latest bout $LATEST"
for id in $(seq 1 "$LATEST"); do echo "bout $id: $(cast call "$ARENA" "getBout(uint256)((address,address,uint64,uint64,uint16,uint8,bool,int256,int256,uint256,uint256,bytes8,bytes8))" "$id" --rpc-url "$RPC_URL")"; done
START=$(( LATEST > 5 ? LATEST - 5 : 1 ))
for id in $(seq "$START" "$LATEST"); do
  for fn in bell knockout settle; do
    if cast call "$ARENA" "$fn(uint256)" "$id" --from "$FROM" --rpc-url "$RPC_URL" >/dev/null 2>&1; then
      echo "bout $id: $fn"
      [ -z "${KEEPER_KEY:-}" ] && continue
      DATA="$(cast calldata "$fn(uint256)" "$id")$SFX"
      cast send "$ARENA" "$DATA" --private-key "$KEEPER_KEY" --rpc-url "$RPC_URL" --json | jq -r '"  tx " + .transactionHash + " status " + .status' \
        || cast send "$ARENA" "$fn(uint256)" "$id" --private-key "$KEEPER_KEY" --rpc-url "$RPC_URL" --json | jq -r '"  tx " + .transactionHash + " status " + .status'
    fi
  done
done
