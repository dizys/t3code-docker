#!/bin/sh
cli=/run/t3code-services/tailscale
if [ ! -x "$cli" ]; then
  echo 'Managed Tailscale is unavailable. Enable T3CODE_TAILSCALE_SERVE=1 and start Tailscale in Setup → Services.' >&2
  exit 127
fi
exec "$cli" --socket=/run/t3code-services/tailscale.sock "$@"
