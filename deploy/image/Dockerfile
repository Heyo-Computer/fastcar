# Firecracker rootfs for the fastcar agent harness (server + built web UI +
# local Postgres), built with `heyvm mvm build`.
#
# heyvm does NOT run this as a container: it runs `docker build`, then
# `docker create` + `docker export`, then mke2fs over the exported tree. Only
# the *filesystem* survives — ENV, CMD, ENTRYPOINT, WORKDIR and USER are image
# config and are dropped. The real entry point is the kernel's `init=/init.sh`,
# and there is no systemd/cloud-init to fix anything up at runtime.
#
# Two consequences drive the layout:
#
#   1. **The rootfs is recopied from the base image on every cold boot.** The
#      only durable storage is the data disk (/dev/vdb, mounted by init.sh at
#      /workspace). Postgres's data dir, fastcar's Pi session JSONL, and cloned
#      repos therefore all live under /workspace — never on the rootfs.
#
#   2. **No env vars are baked here.** Configuration (API keys, model slugs,
#      DATABASE_URL) comes exclusively from the deployment JSON's vm.env_vars,
#      which heyvmd exports into the environment of vm.start_command
#      (/opt/fastcar/start.sh). init.sh only does system bring-up.
#
# Build (context must be the repo root — see deploy/build-image.sh):
#
#     ./deploy/build-image.sh
#     # or: heyvm mvm build --local-only -f deploy/image/Dockerfile -c . -n fastcar
#
# The result lands at ~/.heyo/images/firecracker/fastcar.ext4, which is what
# `vm.image` in deploy/fastcar.json names.

# node:22 on Debian bookworm: fastcar needs Node >= 22.19 (Pi SDK), and the
# official image's glibc userland boots fine under Firecracker. Pinned to the
# major only — the app pins its own dependencies via package-lock.json.
#
# -slim, and that is load-bearing rather than tidiness. heyvmd's
# `POST /sandbox-deploy` is fully synchronous — it copies this rootfs to
# run/<id>/rootfs.ext4 and boots the VM inside the HTTP request — while app-lb's
# SDK client gives that call 30s. The copy only avoids being a byte-for-byte
# read/write when the image store is on XFS-with-reflink or btrfs; on ext4 (what
# us2 runs) `reflink_or_copy` falls back to a full copy, measured at ~26s for the
# 2094 MB image the non-slim base produced. That overran the timeout on every
# single create, so the pool never got a VM and the deployment never came up —
# with no boot failure to show for it, because the guest was never reached.
#
# The full bookworm base carries ~760 MB of build toolchain (gcc, python3, the
# node-gyp prerequisites) that nothing here needs at runtime: every dependency
# below resolves to a prebuilt binary, so -slim builds clean. Measured on this
# tree: export tar 1691 MB -> 929 MB, rootfs 2094 MB -> 1178 MB, copy 26s -> 9s.
#
# Keep it small. Rootfs bytes are paid on every cold boot against that 30s
# budget, so anything added here is spent twice — once on disk, once on latency.
# Two things to reach for before the base image if it grows again: `postgresql`
# is only there for the *local* fallback DB and is dead weight whenever
# vm.env_vars sets an external DATABASE_URL, and `npm install` keeps the web
# build's devDependencies (vite, tailwind, typescript) in the runtime tree.
# Neither is free to remove — init.sh probes for initdb, and `npm prune
# --omit=dev` would take tsx with it, which start.sh runs the server through.

# ---------------------------------------------------------------------------
# codegraph — tree-sitter code navigation, built here and copied in as a single
# 8.6 MB binary. It gives the agents symbol-level search over cloned
# repos (rust/python/js/ts): `search` returns declarations instead of every
# textual hit, `outline` renders a 690-line file as 45 signature lines, and
# `snippet` pulls one function instead of a whole file. It complements grep
# rather than replacing it — it indexes symbols only, so string literals,
# config, SQL, shell and markdown still need grep.
#
# Built from source in a throwaway stage: only the binary crosses into the
# rootfs, so the ~1.3 GB Rust toolchain costs image build time (~1 min cold,
# 16 s of it cargo) and zero rootfs bytes. Measured on this tree: export tar
# 929 MB -> 938 MB, i.e. +9 MB (~1%) for the stripped binary — the one addition
# here that is paid on every cold boot, and the reason it is stripped.
#
# The builder is bookworm because the runtime base is: the binary links glibc
# dynamically, so the two Debian releases have to match. Swapping either base
# without the other gives a rootfs whose codegraph dies on a symbol version
# error the first time an agent runs it. (Architecture follows the build host,
# like every other layer here — build on the same arch the VM runs.)
#
# The toolchain is pinned to a minor version, not `rust:1`. codegraph declares
# no rust-toolchain.toml and no rust-version, so this line is the *only* place
# its toolchain is decided: `rust:1` floats forward and would let a future
# release change or break a build of source that never moved. Its Cargo.toml is
# edition 2024, so the floor is Rust 1.85; 1.97 is what this was verified on.
# The tag still takes patch updates within 1.97.
#
# CODEGRAPH_REF is pinned rather than tracking main. `heyvm mvm build` passes no
# --build-arg, so these defaults are the real configuration — an unpinned ref
# would silently change the agents' search tool between image builds. Bump it
# deliberately, and note the repo is public (no build-time credentials). The
# commit need not be a branch tip: GitHub serves any reachable SHA.
FROM rust:1.97-slim-bookworm AS codegraph
ARG CODEGRAPH_REPO=https://github.com/Heyo-Computer/heyo-public.git
ARG CODEGRAPH_REF=0df9faba2d70242a2e231b8d15cf04e0feb690b6
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
# Fetch just the pinned commit: the whole repo is only ~7 MB of history, and a
# single-commit fetch keeps the builder honest about what it is compiling.
RUN git init /src \
    && git -C /src remote add origin "$CODEGRAPH_REPO" \
    && git -C /src fetch --depth 1 origin "$CODEGRAPH_REF" \
    && git -C /src checkout FETCH_HEAD
WORKDIR /src/codegraph
# --locked builds the dependency set in the committed Cargo.lock and fails if it
# is stale, so the pinned commit fully determines the binary. The versions are
# echoed because this is the only record of what built it when a future bump
# breaks something.
RUN rustc --version \
    && cargo build --release --locked \
    && strip target/release/codegraph \
    && ./target/release/codegraph --version

# ---------------------------------------------------------------------------
# heyctl — the kubectl-shaped CLI for app-lb's admin API, built here and copied
# in as a single stripped binary the agents drive through the `heyctl` tool
# (server/src/tools/heyctl.ts). It controls deployments, microVM pools,
# certificates, secrets, jobs and disks, and runs commands inside a deployment's
# VM (`exec`/`shell`) — the surface the agents need to operate app-lb without
# shelling out to raw curl.
#
# Same throwaway-stage discipline as codegraph: only the binary crosses into the
# rootfs, so the Rust toolchain costs build time and zero rootfs bytes. The
# binary links glibc dynamically, so the builder is bookworm to match the runtime
# base — the same constraint that pins codegraph's builder.
#
# HEYCTL_REF is pinned to the same commit as CODEGRAPH_REF for the same reason
# (`heyvm mvm build` passes no --build-arg, so these defaults are the real
# configuration) and the same convenience: the repo is public, the commit need
# not be a branch tip. The heyctl crate lives at app-lb/heyctl/ inside the repo,
# a member of the app-lb workspace (app-lb/Cargo.toml), so the build runs from
# /src/app-lb with `-p heyctl` and the binary lands at
# /src/app-lb/target/release/heyctl. --locked fails if Cargo.lock is stale, so
# the pinned commit fully determines the binary.
FROM rust:1.97-slim-bookworm AS heyctl
ARG HEYCTL_REPO=https://github.com/Heyo-Computer/heyo-public.git
ARG HEYCTL_REF=0df9faba2d70242a2e231b8d15cf04e0feb690b6
# git fetches the source; pkg-config and libssl-dev are here because this build
# reaches OpenSSL and the slim Rust base carries neither. The chain is not
# obvious from anything above: heyctl's default feature is `cli`, `cli` pulls
# `artifact` (the `art serve` client behind `heyctl artifact push`), `artifact`
# pulls ureq with `native-tls`, and that is openssl-sys. Its build script needs
# pkg-config to locate the library and the headers to compile against; without
# them the stage dies with a build-script `exit code: 101` pages deep in cargo
# output, with nothing in the message naming TLS.
#
# Builder-stage only, so this costs zero rootfs bytes — but the binary that
# crosses into the runtime links libssl.so.3/libcrypto.so.3 dynamically, which
# is why the final stage names libssl3 in its apt line rather than relying on
# curl and postgresql to keep dragging it in.
RUN apt-get update && apt-get install -y --no-install-recommends git pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
RUN git init /src \
    && git -C /src remote add origin "$HEYCTL_REPO" \
    && git -C /src fetch --depth 1 origin "$HEYCTL_REF" \
    && git -C /src checkout FETCH_HEAD
WORKDIR /src/app-lb
RUN rustc --version \
    && cargo build --release --locked -p heyctl \
    && strip target/release/heyctl \
    && ./target/release/heyctl --version

FROM node:22-bookworm-slim

# System deps, per heyvm image conventions plus fastcar's own needs:
#   iproute2        — init.sh brings eth0 up; the kernel's ip= only assigns it
#   openssh-server  — how `serverctl exec` / `serverctl shell` get in
#   e2fsprogs       — the data disk arrives raw; the guest runs mkfs.ext4 itself
#   ca-certificates — outbound TLS to OpenRouter/Anthropic/Tavily
#   git             — the whole point of the repos integration
#   postgresql      — local DB, data dir on /workspace (survives cold boots)
#   libssl3         — heyctl links OpenSSL dynamically (ureq/native-tls, see the
#                     heyctl stage). It also arrives transitively via curl and
#                     postgresql; named here so a change to either cannot drop
#                     it and leave `heyctl` dying on a missing .so in the guest
#   curl            — start.sh/preflight health probes
#   chromium        — headless browser behind the agents' browser_check tool
#                     (tools/browserCheck.ts drives it via playwright-core, no
#                     runtime download). fonts-liberation keeps its screenshots
#                     from rendering as tofu. This is the heaviest line here
#                     (~250 MB installed, ~2s of cold-boot copy at the measured
#                     ~130 MB/s) — drop it first if the rootfs ever pushes the
#                     30s sandbox-deploy budget; browser_check degrades to a
#                     clear "no Chromium found" tool error without it.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        chromium \
        curl \
        e2fsprogs \
        fonts-liberation \
        git \
        iproute2 \
        libssl3 \
        openssh-server \
        postgresql \
    && rm -rf /var/lib/apt/lists/*

# SSH access, per the heyvm image convention: root without a password, host
# keys generated at build time (boot-time keygen is slow on a microVM with
# little entropy and would be paid on every cold start).
RUN mkdir -p /run/sshd /etc/ssh/sshd_config.d \
    && echo "PermitRootLogin yes" >> /etc/ssh/sshd_config \
    && echo "PermitEmptyPasswords yes" >> /etc/ssh/sshd_config \
    && echo "PasswordAuthentication yes" > /etc/ssh/sshd_config.d/50-heyo.conf \
    && chmod 644 /etc/ssh/sshd_config.d/50-heyo.conf \
    && passwd -d root \
    && ssh-keygen -A

# Staged resolver, copied over /etc/resolv.conf by init.sh. It cannot be
# written to /etc/resolv.conf at build time (Docker bind-mounts that path
# during builds), and it cannot be an ARG (`heyvm mvm build` passes no
# --build-arg through). Edit deploy/image/resolv.conf or let build-image.sh
# rewrite it from DNS_SERVER.
COPY deploy/image/resolv.conf /etc/heyo/resolv.conf

# The code-navigation binary from the stage above. /usr/local/bin is on PATH for
# both `serverctl exec` and the agents' bash tool, and the server shells out to
# it by bare name after a clone (services/git.ts).
COPY --from=codegraph /src/codegraph/target/release/codegraph /usr/local/bin/codegraph

# The app-lb admin CLI from the stage above. /usr/local/bin is on PATH for
# `serverctl exec` and the agents' bash tool, and the server shells out to it
# by bare name through the heyctl tool (tools/heyctl.ts).
COPY --from=heyctl /src/app-lb/target/release/heyctl /usr/local/bin/heyctl

# gh — the GitHub CLI behind the gh_* tools (services/github.ts): issues, pull
# requests, CI checks and the merge-on-green gate. Pinned prebuilt x86_64
# tarball, checksum-verified; authenticates from GH_TOKEN at run time.
ENV GH_VERSION=2.106.0 \
    GH_SHA256=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033
RUN set -eux; \
    curl -fsSL -o /tmp/gh.tar.gz \
        "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz"; \
    echo "${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gh.tar.gz -C /usr/local --strip-components=1 \
        "gh_${GH_VERSION}_linux_amd64/bin/gh"; \
    rm -f /tmp/gh.tar.gz; \
    gh --version

# The application. Context is the repo root; .dockerignore keeps node_modules,
# local state and build output out of the context so the install below is
# reproducible inside the image.
COPY . /opt/fastcar
WORKDIR /opt/fastcar
RUN npm install \
    && npm run build \
    && npm cache clean --force

# Boot and start scripts. init.sh is PID 1 (system bring-up only); start.sh is
# the deployment's vm.start_command and the ONLY place the app reads its env.
COPY deploy/image/init.sh /init.sh
COPY deploy/image/start.sh /opt/fastcar/deploy/image/start.sh
COPY deploy/image/preflight.sh /opt/fastcar/deploy/image/preflight.sh
RUN chmod +x /init.sh /opt/fastcar/deploy/image/start.sh /opt/fastcar/deploy/image/preflight.sh \
    && ln -sf /opt/fastcar/deploy/image/start.sh /opt/fastcar/start.sh \
    && ln -sf /opt/fastcar/deploy/image/preflight.sh /opt/fastcar/preflight.sh

# Build-time proof the load-bearing pieces exist — each otherwise fails only
# once a VM is booted and app-lb is waiting on a health check that never turns:
RUN test -x /init.sh \
    && test -x /usr/sbin/sshd \
    && test -x /usr/sbin/mkfs.ext4 \
    && node --version \
    && git --version \
    && codegraph --version \
    && heyctl --version \
    && chromium --version \
    && ls /usr/lib/postgresql/*/bin/initdb \
    && node_modules/.bin/tsx --version \
    && test -f web/dist/index.html \
    && echo "image checks passed"

# The utilities init.sh and preflight.sh call that arrive with the *base image*
# rather than an apt line above, so nothing names them and a base swap can drop
# one silently. Each failure here is invisible until a VM is booted: without
# `hostname`/`dmesg` init.sh merely logs noise, but a missing `blkid` makes it
# reformat the data disk on every boot, and a missing `su` leaves Postgres
# unstarted while the guest still prints HEYVM_READY and passes its health check.
RUN for bin in hostname dmesg blkid su mountpoint; do \
        command -v "$bin" >/dev/null || { echo "missing base utility: $bin"; exit 1; }; \
    done \
    && echo "base utility checks passed"

# Documentation only — docker export drops both. 3000 is the guest port app-lb
# proxies and health-checks (vm.port in fastcar.json).
EXPOSE 3000
CMD ["/init.sh"]
