#!/bin/sh
# Builds the keychain helper into build/keychain/. Every release ships the committed binary, so
# rebuild it only to change the helper: a new binary has a new code hash, and every Mac asks once
# more for keychain access. scripts/release.mjs checks the shipped hash against
# build/keychain/cdhash. The committed binary is the artifact; the fixed module name makes a build
# from the same source and toolchain the same bytes, to compare it with.
set -eu
cd "$(dirname "$0")/../.."
mkdir -p build/keychain
xcrun swiftc -O -target arm64-apple-macos13.0 -module-name VolplaneKeychain -framework Security \
  -o build/keychain/volplane-keychain native/keychain/main.swift
