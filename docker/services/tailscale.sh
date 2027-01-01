#!/bin/sh
cli=/run/t3code-services/tailscale
if [ ! -x "$cli" ]; then
  # T3 Code recognises this wording as Tailscale being off.
  echo "failed to connect to local tailscaled; it doesn't appear to be running. Start Tailscale in Setup > Services." >&2
  exit 1
fi
exec "$cli" --socket=/run/t3code-services/tailscale.sock "$@"
