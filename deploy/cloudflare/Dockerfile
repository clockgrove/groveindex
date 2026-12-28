# The published images, by digest. `node select-image.ts` writes the last line.
FROM ghcr.io/clockgrove/groveindex:1.3.0@sha256:b9b495a0474068c7fca89e65c6dcce1c874a631597184f2ee25f43b7ddb77319 AS full
FROM ghcr.io/clockgrove/groveindex:1.3.0-slim@sha256:755d57cc4338822a72817e3491a35545e747b45783eb91626f8944d270f4200c AS slim
FROM ghcr.io/clockgrove/groveindex:1.3.0-text@sha256:a45ed23851295034c14962e7f69f0a6fd49a15c515558674dfca4712d5f2e119 AS text
FROM full
