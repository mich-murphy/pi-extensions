FROM rust:1.100.1-slim-bookworm@sha256:47145dcd375f5f2a29b245a79009b5a341c6001cf42e9bff5f5e5ab9f4abf16a AS rust

FROM node:26-bookworm@sha256:b355f0cc26c413eda7a4e04be3d14a992b5aa37ee2a5d772f626f01f77c47255
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH \
    CARGO_BUILD_JOBS=4 \
    CI=true
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 rsync tmux \
  && rm -rf /var/lib/apt/lists/*
RUN git config --system user.email sandbox@localhost \
  && git config --system user.name sandbox \
  && git config --system init.defaultBranch main
RUN chown -R node:node /usr/local/cargo /usr/local/rustup \
  && mkdir /sandbox && chown node:node /sandbox
WORKDIR /sandbox
