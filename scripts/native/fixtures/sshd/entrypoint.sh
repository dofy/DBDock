#!/bin/sh
# A fresh host key per container, so each run pins its own key.
set -eu
: "${TUNNEL_PASSWORD:?}" "${TUNNEL_PUBLIC_KEY:?}"
ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/ssh_host_ed25519_key
echo "tunnel:${TUNNEL_PASSWORD}" | chpasswd
install -d -m 700 -o tunnel -g tunnel /home/tunnel/.ssh
printf '%s\n' "$TUNNEL_PUBLIC_KEY" > /home/tunnel/.ssh/authorized_keys
chown tunnel:tunnel /home/tunnel/.ssh/authorized_keys
chmod 600 /home/tunnel/.ssh/authorized_keys
unset TUNNEL_PASSWORD TUNNEL_PUBLIC_KEY
exec /usr/sbin/sshd -D -e
