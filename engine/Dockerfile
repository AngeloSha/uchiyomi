# The extension engine Uchiyomi runs: Suwayomi-Server exactly as released, with one fix in dex2jar, the library it
# converts Android extensions with (#501, upstream Suwayomi/Suwayomi-Server#2612). See engine/README.md.
# Published as ghcr.io/angelosha/uchiyomi:engine-<pin> by .github/workflows/engine-image.yml.
#
# The tag below is the engine pin: bff/test/enginePins.test.ts holds it equal to desktop/src/engine-pin.json and
# scripts/engine/bump.mjs moves it with every other pin.
ARG SUWAYOMI_IMAGE=ghcr.io/suwayomi/suwayomi-server:v2.4.2366

# Only the jar is taken from here and Java is not architecture-specific, so the build runs once, natively, for
# every platform.
FROM --platform=$BUILDPLATFORM ${SUWAYOMI_IMAGE} AS upstream

FROM --platform=$BUILDPLATFORM eclipse-temurin:21-jdk AS build
WORKDIR /w
COPY --from=upstream /home/suwayomi/startup/tachidesk_latest.jar engine.jar
COPY guard.sha256 Repack.java ./
COPY dex2jar dex2jar
# ⚠️ The patch replaces whole classes of dex2jar 2.4.39. If a new engine ships a different dex2jar, replacing them
# would quietly undo whatever upstream changed, so the build stops here instead: re-base engine/dex2jar on the new
# sources (or drop this image if upstream fixed #2612) and update guard.sha256.
RUN mkdir orig && cd orig && jar xf ../engine.jar com/googlecode/d2j/dex/Dex2jar.class com/googlecode/dex2jar/ir/ts/NewTransformer.class \
 && sha256sum -c ../guard.sha256
RUN mkdir out && javac -nowarn --release 11 -cp engine.jar -d out $(find dex2jar -name '*.java') \
 && java Repack.java engine.jar out tachidesk_latest.jar

FROM ${SUWAYOMI_IMAGE}
COPY --from=build /w/tachidesk_latest.jar /home/suwayomi/startup/tachidesk_latest.jar
