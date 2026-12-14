#!/usr/bin/env bash

run_stellar() {
  local diagnostic
  if ! diagnostic=$(stellar --filter-logs off --no-cache "$@" 2>&1 >/dev/null); then
    if [[ -n "$diagnostic" ]]; then
      printf '%s\n' "$diagnostic" >&2
    fi
    return 1
  fi
}

main() (
  set +x
  set -euo pipefail
  command -v stellar >/dev/null || { printf 'Install Stellar CLI 30.0.1 and add it to PATH.\n' >&2; return 1; }

  local address
  if ! address=$(stellar --quiet keys address docket-demo 2>/dev/null); then
    printf 'Creating the docket-demo identity in the Stellar CLI keystore.\n'
    run_stellar keys generate docket-demo --network testnet || {
      printf 'Could not create the testnet identity.\n' >&2
      return 1
    }
    address=$(stellar --quiet keys address docket-demo 2>/dev/null) || {
      printf 'Could not read the new testnet identity.\n' >&2
      return 1
    }
    if [[ "$address" =~ ^G[A-Z2-7]{55}$ ]]; then
      printf 'Requesting test XLM.\n'
      run_stellar keys fund "$address" --network testnet || {
        printf 'Friendbot funding failed. Rerun stellar keys fund docket-demo --network testnet, then retry setup.\n' >&2
        return 1
      }
    fi
  fi
  if [[ ! "$address" =~ ^G[A-Z2-7]{55}$ ]]; then
    printf 'Stellar CLI did not return a public G-address.\n' >&2
    return 1
  fi

  printf 'Adding the Circle testnet USDC trustline.\n'
  run_stellar tx new change-trust --network testnet --source-account docket-demo --sign-with-key docket-demo \
    --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 || {
      printf 'Could not add the trustline. If the account needs test XLM, run stellar keys fund docket-demo --network testnet and retry.\n' >&2
      return 1
    }
  printf '\nOpen https://faucet.circle.com/, choose USDC and Stellar Testnet, and send to this public G-address:\n%s\n' "$address"
  printf '\nAfter receiving USDC, run:\nDOCKET_NETWORK=testnet DOCKET_SOURCE=docket-demo npm run demo\n'
)

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
