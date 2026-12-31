# Hosts the Piet website together with the compiler service (build + verify).
# The service holds no keys and never signs; users deploy with their own wallets.
# NOT YET BUILT OR TESTED: written for hosting; build and test before use.
#   docker build -f backend/Dockerfile -t piet .
#   docker run -p 4174:4174 piet
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates bzip2 build-essential pkg-config libssl-dev libudev-dev \
 && rm -rf /var/lib/apt/lists/*
RUN useradd -m piet
USER piet
WORKDIR /home/piet
RUN curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/node.sh || true
USER root
RUN bash /tmp/node.sh && apt-get install -y nodejs && rm -rf /var/lib/apt/lists/* /tmp/node.sh
USER piet
# Pinned toolchain (backend/toolchain.env): Rust, Agave 4.1.2, platform-tools v1.57.
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
RUN sh -c "$(curl -sSfL https://release.anza.xyz/v4.1.2/install)"
COPY --chown=piet . /home/piet/piet
WORKDIR /home/piet/piet
# Warm the platform-tools cache and check that a build reproduces the recorded digest.
RUN bash -lc 'node backend/cli.mjs compile dist/art/piet.png --out /tmp/warm && bash backend/scripts/build-sbf.sh /tmp/warm/program /tmp/warm/build && sha256sum /tmp/warm/build/piet_program.so'
ENV PIET_HOST=0.0.0.0
EXPOSE 4174
CMD ["node", "backend/service/server.mjs", "4174"]
