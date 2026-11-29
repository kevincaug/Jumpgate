#!/usr/bin/env bash
# Sets up throwaway test servers on a Linux dev box / container (needs root):
#   - user "tester" / password "testpass123"
#   - OpenSSH on 127.0.0.1:2222 with password + key auth and TCP forwarding
#   - OpenSSH on 127.0.0.1:2223 allowing keyboard-interactive only
#   - xrdp on 127.0.0.1:3389 with an xterm session (TLS logon, no NLA)
#   - FreeRDP's shadow server on :3390 with NLA (CredSSP/NTLM), showing display :98
# Keys and config go to $E2E_WORK (default: /tmp/jumpgate-e2e).
set -euo pipefail
WORK=${E2E_WORK:-/tmp/jumpgate-e2e}
mkdir -p "$WORK/sshd"
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq openssh-server xrdp xorgxrdp xterm xclip x11-xserver-utils xvfb webkit2gtk-driver \
  freerdp3-shadow-x11 winpr3-utils >/dev/null

id tester >/dev/null 2>&1 || useradd -m -s /bin/bash tester
echo 'tester:testpass123' | chpasswd
cd "$WORK/sshd"
[ -f host_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f host_ed25519
[ -f client_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f client_ed25519
[ -f client_enc ] || ssh-keygen -q -t ed25519 -N 'keypass' -f client_enc
[ -f client_rsa ] || ssh-keygen -q -t rsa -b 3072 -N '' -f client_rsa
install -d -m 700 -o tester -g tester /home/tester/.ssh
cat client_ed25519.pub client_enc.pub client_rsa.pub > /home/tester/.ssh/authorized_keys
chown tester:tester /home/tester/.ssh/authorized_keys && chmod 600 /home/tester/.ssh/authorized_keys
cat > sshd_config <<CFG
Port 2222
ListenAddress 127.0.0.1
HostKey $WORK/sshd/host_ed25519
PasswordAuthentication yes
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AllowTcpForwarding yes
UsePAM yes
PidFile $WORK/sshd/sshd.pid
Subsystem sftp internal-sftp
CFG
# A second server on :2223 that only allows keyboard-interactive (PAM), like
# many hardened or 2FA-enabled hosts.
sed -e 's/^Port 2222/Port 2223/' -e 's/^PasswordAuthentication yes/PasswordAuthentication no/' \
    -e 's/^KbdInteractiveAuthentication no/KbdInteractiveAuthentication yes/' \
    -e "s|^PidFile .*|PidFile $WORK/sshd/sshd-kbd.pid|" sshd_config > sshd_kbd_config
echo "AuthenticationMethods keyboard-interactive" >> sshd_kbd_config
mkdir -p /run/sshd
pkill -f "sshd -f $WORK/sshd/sshd_config" || true
pkill -f "sshd -f $WORK/sshd/sshd_kbd_config" || true
/usr/sbin/sshd -f sshd_config -E "$WORK/sshd/sshd.log"
/usr/sbin/sshd -f "$WORK/sshd/sshd_kbd_config" -E "$WORK/sshd/sshd-kbd.log"

printf '#!/bin/sh\nxsetroot -solid steelblue\nexec xterm -geometry 90x28+20+20\n' > /home/tester/.xsession
chmod +x /home/tester/.xsession && chown tester:tester /home/tester/.xsession
chmod 644 /etc/ssl/private/ssl-cert-snakeoil.key 2>/dev/null || true
mkdir -p /run/xrdp && chown xrdp /run/xrdp 2>/dev/null || true
pkill xrdp || true; pkill xrdp-sesman || true; sleep 0.5
rm -f /var/run/xrdp/*.pid /run/xrdp/*.pid
/usr/sbin/xrdp-sesman && /usr/sbin/xrdp
# NLA server: FreeRDP shadows a virtual display; logons are checked against a SAM file.
mkdir -p "$WORK/nla"
echo "tester:::$(winpr-hash3 -u tester -p testpass123):::" > "$WORK/nla/SAM"
pgrep -f "Xvfb :98" >/dev/null || { Xvfb :98 -screen 0 1024x768x24 >/dev/null 2>&1 & sleep 1; }
DISPLAY=:98 xsetroot -solid darkgreen
pgrep -f "xterm.*-display :98" >/dev/null || { xterm -display :98 -geometry 80x24+40+40 >/dev/null 2>&1 & }
pkill -f freerdp-shadow-cli3 || true
DISPLAY=:98 nohup freerdp-shadow-cli3 /port:3390 "/sam-file:$WORK/nla/SAM" >"$WORK/nla/shadow.log" 2>&1 &
sleep 2
echo "servers ready; keys in $WORK/sshd"
