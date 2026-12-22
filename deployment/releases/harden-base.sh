#!/bin/sh
set -eu

# Fixed Ubuntu 26.04 security packages; never use an unversioned dist-upgrade.
openssl_version=3.5.5-1ubuntu3.8
curl_version=8.18.0-1ubuntu2.9
brotli_version=1.2.0-3ubuntu0.1
apt_version=3.2.1ubuntu0.1
glibc_version=2.43-2ubuntu2.8
dbus_version=1.16.2-2ubuntu4.1
shadow_version=1:4.17.4-2ubuntu3.2
# Ubuntu mirrors can drop connections during parallel CI image builds.
# Retry downloads, bound each connection attempt, and reject incomplete indexes.
apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 \
  -o Acquire::https::Timeout=30 -o APT::Update::Error-Mode=any update
apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 \
  -o Acquire::https::Timeout=30 install -y --no-install-recommends \
  "libssl3t64=$openssl_version" "openssl=$openssl_version" \
  "openssl-provider-legacy=$openssl_version" \
  "curl=$curl_version" "libcurl4t64=$curl_version" \
  "libcurl3t64-gnutls=$curl_version" \
  "libbrotli1=$brotli_version" \
  "apt=$apt_version" "libapt-pkg7.0=$apt_version" \
  "libc6=$glibc_version" "libc-bin=$glibc_version" \
  "libc-gconv-modules-extra=$glibc_version" \
  "dbus=$dbus_version" "dbus-bin=$dbus_version" \
  "dbus-daemon=$dbus_version" "dbus-user-session=$dbus_version" \
  "dbus-session-bus-common=$dbus_version" \
  "dbus-system-bus-common=$dbus_version" "libdbus-1-3=$dbus_version" \
  "passwd=$shadow_version" "login.defs=$shadow_version"
# WFM images start Node directly; Pebble is not an entrypoint or runtime service.
rm -f /usr/bin/pebble
rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
rm -f /var/log/apt/* /var/log/dpkg.log /var/log/alternatives.log /var/cache/ldconfig/aux-cache

# Preserve the previous release's UID/GID for existing named/bind volumes.
if [ "$(id -u pwuser)" != 1000 ]; then
  test "$(id -u ubuntu)" = 1000
  userdel ubuntu
  if getent group ubuntu >/dev/null; then groupdel ubuntu; fi
  usermod -u 1000 pwuser
  groupmod -g 1000 pwuser
  chown -R pwuser:pwuser /home/pwuser
fi
test "$(id -u pwuser)" = 1000
test "$(id -g pwuser)" = 1000
