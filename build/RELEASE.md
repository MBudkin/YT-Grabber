# Building and checking a Windows release

Use x64 CPython 3.11–3.14 with pip 22.3 or later and Windows PowerShell 5.1. Supply the interpreter with `-Python` if it is outside the default Python install manager directory. The build uses a temporary virtual environment and verifies every wheel against [requirements.txt](requirements.txt). The pinned FFmpeg archive and yt-dlp binary may be supplied with `-FFmpegArchive` and `-YtDlp`. Local and downloaded copies must match the same SHA-256 values.

## Local testing

Run these commands from the repository root with Node.js 24 and Python. The signature tests require `cryptography` from [requirements.txt](requirements.txt). The media tests use yt-dlp and FFmpeg from the local installation or the directory set in `YTG_TEST_BIN`. The live test in `host/test_host.py` is separate and contacts YouTube.

```powershell
python -B -m unittest discover -s host -v
node --test tests/extension.test.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File tests/setup.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File build/build.ps1
```

The local package goes to `dist/dev/YT-Grabber.zip`. Install it manually on a test profile. The automatic updater only accepts signed releases.

## Official signing

The release key named `YT-Grabber-Release-v1` lives in the publisher's Windows user [CNG key store](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.cngkey.create?view=netframework-4.8.1). Only its public modulus is in [the verifier](../host/release_verification.py). Keep access to this Windows profile and arrange a protected key backup before migrating or reinstalling Windows. A newly generated key cannot sign updates for existing clients. A key rotation needs a transition release authenticated by the existing key.

1. Update both version constants and the release notes. Run the tests and check the release archive on an isolated profile.
2. Run the following commands as the publisher.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File build/build.ps1 -SignRelease
python -B build/package.py verify dist/YT-Grabber.zip
python -B tests/release.py
Get-FileHash -Algorithm SHA256 dist/YT-Grabber.zip
```

3. Check that the isolated install and native messaging test passes. It uses a temporary profile and replaces registry writes with a check of the generated native manifest.
4. Verify the detached archive signature with the [public key](release-public.pem) from a trusted checkout.

```powershell
openssl dgst -sha256 -verify build/release-public.pem -signature dist/YT-Grabber.zip.sig -sigopt rsa_padding_mode:pss -sigopt rsa_pss_saltlen:32 dist/YT-Grabber.zip
```

5. Use tag `vX.Y.Z` and attach the unmodified `dist/YT-Grabber.zip`, `dist/YT-Grabber.zip.sha256` and `dist/YT-Grabber.zip.sig`. Compare the release asset digests with the local checksums.

`release.sig` is a binary RSA-PSS signature of the exact UTF-8 bytes of `release.json`, with SHA-256, MGF1-SHA256 and a 32-byte salt. The manifest covers every payload file, including the setup scripts. The Python verifier uses the [cryptography library](https://cryptography.io/en/latest/hazmat/primitives/asymmetric/rsa/). This signature authenticates application updates. Windows Authenticode signing of the EXE is separate.
