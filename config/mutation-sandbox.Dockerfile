# The container of scripts/mutation-sandbox.sh: Node, the pinned Rust toolchain for the pi-peers
# gateway, tmux for the pi-scrollback journey and Python for the end-to-end helpers. Tests run
# as the image's `node` user: as root, tests that remove write permission to make a write fail
# could still write.
FROM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS rust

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
# Cargo writes its registry cache under CARGO_HOME. A new, empty volume copies the owner of
# /sandbox.
RUN chown -R node:node /usr/local/cargo /usr/local/rustup \
  && mkdir /sandbox && chown node:node /sandbox
WORKDIR /sandbox
