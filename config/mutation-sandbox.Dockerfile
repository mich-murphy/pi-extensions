# The container of scripts/mutation-sandbox.sh: Node, the pinned Rust toolchain for the pi-peers
# gateway, tmux for the pi-scrollback journey and Python for the end-to-end helpers. Tests run
# as the image's `node` user: as root, tests that remove write permission to make a write fail
# could still write.
FROM rust:1.100.0-slim-bookworm@sha256:bb875b0f8ce726053e259034848c471840e96bfe591fd52556178ae9a05e6126 AS rust

FROM node:26-bookworm@sha256:a267362a914c45558402f13d3060af8fabefaee587799f2bb03f688108779f4d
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
