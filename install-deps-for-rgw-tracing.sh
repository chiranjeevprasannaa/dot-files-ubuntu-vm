#!/usr/bin/env bash
# Run as the VM user. Ceph itself can be built later in ~/ceph/build.
set -euo pipefail
src=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/bin" && pwd -P)
dest="$HOME/bin"

if [[ -n ${SUDO_USER:-} && $EUID == 0 ]]; then
    echo "Run without sudo. Only apt needs privileges." >&2
    exit 1
fi

missing=()
for pkg in uftrace python3 iproute2 binutils; do
    if [[ $(dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null) != installed ]]; then
        missing+=("$pkg")
    fi
done
if (( ${#missing[@]} )); then
    elevate=()
    if (( EUID != 0 )); then elevate=(sudo); fi
    "${elevate[@]}" apt-get update
    "${elevate[@]}" apt-get install -y "${missing[@]}"
fi

/usr/bin/python3 -c 'from os import pidfd_open; from signal import pidfd_send_signal'
version=$(/usr/bin/uftrace --version)
for feature in dynamic dwarf tui; do
    if [[ $version != *"$feature"* ]]; then
        echo "Need uftrace with $feature support. Found $version" >&2
        exit 1
    fi
done

mkdir -p "$dest"
mkdir -p -m 700 "$HOME/traces/rgw" "$HOME/traces/rgw-src"
# A checkout directly in HOME already provides both commands.
if [[ ! "$src" -ef "$dest" ]]; then
    for name in uftrace-rgw uftrace-rgw-src; do
        if [[ -e "$dest/$name" || -L "$dest/$name" ]]; then
            if ! cmp -s "$src/$name" "$dest/$name"; then
                echo "Back up or move the existing $dest/$name before installing." >&2
                exit 1
            fi
        fi
    done
    if [[ ! -e "$dest/uftrace-rgw" ]]; then
        install -m 755 "$src/uftrace-rgw" "$dest/uftrace-rgw"
    fi
    if [[ ! -e "$dest/uftrace-rgw-src" ]]; then
        ln -s uftrace-rgw "$dest/uftrace-rgw-src"
    fi
fi

guard='[[ :$PATH: == *":$HOME/bin:"* ]] || export PATH="$HOME/bin:$PATH"'
for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
    if ! grep -Fqx "$guard" "$rc" 2>/dev/null; then
        printf '\n# Personal commands\n%s\n' "$guard" >> "$rc"
    fi
done
echo 'Open a new terminal and run uftrace-rgw help or uftrace-rgw-src help.'
