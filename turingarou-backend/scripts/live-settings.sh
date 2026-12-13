#!/bin/sh
# Read or change the prod live settings (src/game/liveSettings.ts) without a redeploy. The token never prints.
#   scripts/live-settings.sh                       read
#   scripts/live-settings.sh '{"ais":3}'           change (applies from the next game)
# A change meant to survive a redeploy also goes in the Railway variable LIVE_SETTINGS (same JSON).
URL=https://turingarou-production.up.railway.app/admin/settings
if [ -z "$1" ]; then
  railway run --service turingarou -- sh -c "curl -s -m 10 -H \"Authorization: Bearer \$ADMIN_TOKEN\" $URL"
else
  printf '%s' "$1" > /tmp/turingarou-live-patch.json
  railway run --service turingarou -- sh -c "curl -s -m 10 -X POST -H \"Authorization: Bearer \$ADMIN_TOKEN\" -H 'content-type: application/json' --data-binary @/tmp/turingarou-live-patch.json $URL"
  rm -f /tmp/turingarou-live-patch.json
fi
echo
