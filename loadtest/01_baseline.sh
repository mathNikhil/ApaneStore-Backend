#!/usr/bin/env bash
# Baseline: 5 requests each to the main storefront calls. Read-only, tiny load. Run on your MAC.
# Usage:  bash 01_baseline.sh https://api.aapnaestore.com rentalhouse 107
API="${1:-https://api.aapnaestore.com}"; SUB="${2:-rentalhouse}"; SID="${3:-107}"
urls=(
  "$API/api/public/store/$SUB"
  "$API/api/public/store/$SUB/catalog"
  "$API/api/store/$SID/rentals/availability"
)
for u in "${urls[@]}"; do
  echo; echo "== $u"
  for i in 1 2 3 4 5; do
    curl -s -o /dev/null -H 'Accept-Encoding: gzip, br' \
      -w "  try $i: HTTP %{http_code}  first-byte %{time_starttransfer}s  total %{time_total}s  downloaded %{size_download} bytes\n" "$u"
    sleep 2
  done
  echo "  headers:"
  curl -s -D - -o /dev/null -H 'Accept-Encoding: gzip, br' "$u" | grep -iE '^(content-encoding|cache-control|cf-cache-status|content-length|server|age):' | sed 's/^/    /'
done
