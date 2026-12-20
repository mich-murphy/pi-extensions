FROM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS rust

FROM node:26-bookworm@sha256:b355f0cc26c413eda7a4e04be3d14a992b5aa37ee2a5d772f626f01f77c47255
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=ghcr.io/j178/prek:0.5.11@sha256:0b8b4b17c964345e0ff8ce6b7b8761f64e695c6cec113dfe7771796b1291af93 /prek /usr/local/bin/prek
ADD --checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88 --chmod=644 https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar /opt/tla2tools.jar
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH \
    CARGO_BUILD_JOBS=4 \
    CI=true
RUN apt-get update \
  && apt-get install -y --no-install-recommends openjdk-17-jre-headless python3 rsync tmux \
  && rm -rf /var/lib/apt/lists/*
RUN printf '%s\n' '#!/bin/sh' 'exec java -cp /opt/tla2tools.jar tlc2.TLC "$@"' > /usr/local/bin/tlc \
  && chmod +x /usr/local/bin/tlc
RUN git config --system user.email sandbox@localhost \
  && git config --system user.name sandbox \
  && git config --system init.defaultBranch main
RUN chown -R node:node /usr/local/cargo /usr/local/rustup \
  && mkdir /sandbox && chown node:node /sandbox
WORKDIR /sandbox
