# The artifacts command in an image of its own, for CI and anywhere without Go or a package manager:
#
#   docker run --rm -e ARTIFACTS_URL -e ARTIFACTS_KEY -v "$PWD:/work" --user "$(id -u):$(id -g)" ghcr.io/usestring/string-artifacts-cli publish /work/report
#
# Build it from sdks/go: docker build -f cmd/artifacts/Dockerfile --build-arg VERSION=1.0.0 .

# The build runs on the builder's own platform and cross-compiles, so the arm64 image builds without emulation.
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
ARG TARGETOS TARGETARCH VERSION=dev
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/artifacts ./cmd/artifacts

# Certificates and an unprivileged user, and nothing else: the command is one static binary. The license rides along
# because the Apache License asks every copy handed on, an image included, to carry it.
FROM gcr.io/distroless/static-debian12:nonroot
LABEL org.opencontainers.image.licenses="Apache-2.0"
COPY LICENSE /usr/share/doc/artifacts/LICENSE
COPY --from=build /out/artifacts /usr/local/bin/artifacts
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/artifacts"]
CMD ["--help"]
