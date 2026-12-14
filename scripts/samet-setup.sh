#!/usr/bin/env bash

main() {
  set -euo pipefail
  command -v stellar >/dev/null || { printf 'Stellar CLI 30.0.1 bulunamadı. Önce CLI’ı PATH’e ekle.\n' >&2; return 1; }
  if ! stellar keys address docket-demo >/dev/null 2>&1; then
    printf 'Testnet kimliği oluşturuluyor ve test XLM alınıyor.\n'
    stellar keys generate docket-demo --network testnet --fund >/dev/null 2>&1 || {
      printf 'Kimlik oluşturma veya test XLM alma başarısız. CLI kurulumunu ve testnet bağlantısını kontrol et.\n' >&2
      return 1
    }
  fi
  local address
  address=$(stellar keys address docket-demo)
  printf 'Circle testnet USDC trustline ekleniyor.\n'
  stellar --quiet --no-cache tx new change-trust --network testnet --source-account docket-demo \
    --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 >/dev/null 2>&1 || {
      printf 'Trustline eklenemedi. Test XLM yoksa stellar keys fund docket-demo --network testnet komutunu çalıştır ve tekrar dene.\n' >&2
      return 1
    }
  printf '\nhttps://faucet.circle.com/ adresini aç. USDC ve Stellar Testnet seçip şu G-adresine gönder:\n%s\n' "$address"
  printf '\nUSDC geldikten sonra:\nDOCKET_NETWORK=testnet DOCKET_SOURCE=docket-demo npm run demo\n'
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
