#!/bin/sh
# Update the Hong Kong server to the latest commit on GitHub main and restart the service.
# Usage: ./deploy.sh            (push your commits to GitHub first)
set -e
HOST=${DEPLOY_HOST:-185.116.89.115}
KEY=${DEPLOY_KEY:-$HOME/.ssh/bluetraders_hk}
ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes "root@$HOST" '
  set -e
  cd /opt/bluetraders/app
  sudo -u bluetraders git pull -q --ff-only
  sudo -u bluetraders node --test test/*.test.js > /tmp/bluetraders-test.log 2>&1 || { tail -30 /tmp/bluetraders-test.log; echo "tests failed, not restarting"; exit 1; }
  systemctl restart bluetraders
  if systemctl list-unit-files bluetraders-bot.service >/dev/null 2>&1; then systemctl restart bluetraders-bot; systemctl is-active bluetraders-bot; fi
  if systemctl list-unit-files bluetraders-arb.service >/dev/null 2>&1; then systemctl restart bluetraders-arb; systemctl is-active bluetraders-arb; fi
  sleep 2
  systemctl is-active bluetraders
  sudo -u bluetraders git log --oneline -1
  curl -s 127.0.0.1:4173/api/health; echo
'
