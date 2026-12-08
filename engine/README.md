# The extension engine image

`ghcr.io/angelosha/uchiyomi:engine-<pin>` is [Suwayomi-Server](https://github.com/Suwayomi/Suwayomi-Server) at the
pinned version (`desktop/src/engine-pin.json`), unchanged except for a fix in
[dex2jar](https://github.com/ThexXTURBOXx/dex2jar), the library it converts Android extensions to Java with. Every
Docker setup in this repository runs it in place of `ghcr.io/suwayomi/suwayomi-server`. The data is the same, so
you can switch between the two images in either direction on the same volume.

## What it fixes

Extensions built with R8 can drop a constructor that does nothing and have the app call the superclass constructor
directly. Android allows that. The JVM does not, and before the fix dex2jar's output either built the wrong class or
called the wrong constructor. Those extensions failed to install with `java.lang.VerifyError` ("Bad type on operand
stack", "Call to wrong <init> method"). The Keiyoushi Runtime is one (#501).

The fix rewrites such a call to a marker constructor on the right class, then adds that constructor to the
converted class, forwarding to exactly the superclass constructor the extension called. No constructor body runs
that would not have run on Android. Measured on keiyoushi-runtime-v1.6.1: 8+ classes failed verification before,
0 of 80 after. Reported upstream with the patch: Suwayomi/Suwayomi-Server#2612.

## Layout

- `dex2jar/`: the three changed source files, based on dex2jar 2.4.39 (Apache-2.0, as is this patch). Changes are
  marked `Uchiyomi`. `NewTransformer` and `Dex2jar` are edited copies; `MissingCtorFixer` is new.
- `guard.sha256`: hashes of the two upstream classes the patch replaces. The build stops if the engine ships
  different ones.
- `Repack.java`: swaps the compiled classes into the engine jar.
- `Dockerfile`: builds it on top of the pinned upstream image.

## When upstream fixes it

Point the compose files back at `ghcr.io/suwayomi/suwayomi-server:<pin>` and delete this folder, the workflow
`.github/workflows/engine-image.yml` and the patched-image test in `bff/test/enginePins.test.ts`.
