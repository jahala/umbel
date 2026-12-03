# The box: umbel, tmux and Claude Code, run as the non-root user `umbel`.
#
# Stage the inputs first (the Linux umbel), then build, or let `wrangler
# deploy` build it:
#   bun cloud/sandbox/build.ts
#   docker build --platform linux/amd64 cloud/sandbox
#
# The image is the stage BOX_IMAGE names: `box`, the product, by default. Only
# the host contract run builds `box-test`, the product with the fake claude in
# place of the real one: `bun cloud/sandbox/build.ts --test`, then the build
# argument BOX_IMAGE=box-test (cloud/wrangler.contract.jsonc).
#
# No secret is baked in. A worker's key is a placeholder the Worker's outbound
# handler swaps (cloud/src/outbound.ts).
ARG BOX_IMAGE=box

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS box

ENV DEBIAN_FRONTEND=noninteractive

# What umbel and its workers run with. tini reaps the tmux server's children.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git jq procps tini tmux \
  && rm -rf /var/lib/apt/lists/*

# Claude Code refuses unattended mode as root, so umbel and every worker run as
# this user (docs/plans/cloud-host.md, check 1).
RUN useradd --create-home --uid 1000 --shell /bin/bash umbel

# The Cloudflare helper DirectoryBackup runs, from the SDK's own release.
COPY --from=cloudflare/sandbox:1.0.3@sha256:fc1740c3cba26461f0ab1771287c84018ab2cca43a70ebb823087c85d780aaec /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

# umbel, built for linux-x64-baseline (the plain target needs AVX2).
COPY build/umbel /usr/local/bin/umbel
RUN chmod 0755 /usr/local/bin/umbel

USER umbel
WORKDIR /home/umbel

# Claude Code 2.1.335 for this user. The SHA-512 is the npm registry's integrity
# for the Linux x64 package.
RUN set -eux; \
  curl -fsSL -o /tmp/claude.tgz \
    https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.335.tgz; \
  echo "1ce2d6e0a10f993ece91e773260cf70f54673e036fb2d9aed4b21f659cbae6c251e68fd93f90cf2ebe11a43e6fbbb09bb7304478a4dff3fe036fc642f8c11abc  /tmp/claude.tgz" | sha512sum -c -; \
  mkdir -p /tmp/claude /home/umbel/.local/bin; \
  tar -xzf /tmp/claude.tgz -C /tmp/claude; \
  install -m 0755 /tmp/claude/package/claude /home/umbel/.local/bin/claude; \
  rm -rf /tmp/claude /tmp/claude.tgz

# Claude's home (CLAUDE_CONFIG_DIR, set by the Worker): onboarding marked done,
# or a fresh home opens on the theme picker (check 1), and no traffic beyond the
# model API, which is all the outbound handler lets through.
RUN mkdir -p /home/umbel/.claude \
  && printf '%s\n' '{"hasCompletedOnboarding":true,"theme":"dark"}' > /home/umbel/.claude/.claude.json \
  && printf '%s\n' '{"env":{"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1","DISABLE_AUTOUPDATER":"1"}}' > /home/umbel/.claude/settings.json

# The worker's cwd: a git repository at a fixed path.
RUN git init --quiet --initial-branch=main /home/umbel/work \
  && git -C /home/umbel/work -c user.name=umbel -c user.email=umbel@localhost \
    commit --quiet --allow-empty -m "box start"

ENTRYPOINT ["/usr/bin/tini", "--", "sleep", "infinity"]

# The host contract run's image: the fake claude installed as `claude`, first on
# the box's PATH, and the fixture its dialog scenario reads. The fakes sleep
# through bc.
FROM box AS box-test
USER root
RUN apt-get update && apt-get install -y --no-install-recommends bc && rm -rf /var/lib/apt/lists/*
COPY build/test/ /opt/umbel-test/
RUN install -m 0755 -o umbel -g umbel /opt/umbel-test/fake-claude.sh /home/umbel/.local/bin/claude
USER umbel

FROM ${BOX_IMAGE}
