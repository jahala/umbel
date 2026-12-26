#!/usr/bin/env bun
import pkg from '../package.json' with { type: 'json' };

// The Homebrew formula for this version: a release's SHA256SUMS in, the text of
// Formula/umbel.rb in jahala/homebrew-tap out.

const SYSTEMS = [
  { os: 'macos', cpu: 'arm', target: 'darwin-arm64' },
  { os: 'macos', cpu: 'intel', target: 'darwin-x64' },
  { os: 'linux', cpu: 'arm', target: 'linux-arm64' },
  { os: 'linux', cpu: 'intel', target: 'linux-x64' },
] as const;

export function formula(version: string, sums: string): string {
  const source = (target: string): string => {
    const file = `umbel-${target}.tar.gz`;
    const sum = sums.match(new RegExp(`^([0-9a-f]{64}) [ *]${file}$`, 'm'))?.[1];
    if (sum === undefined) throw new Error(`no checksum for ${file}`);
    return `      url "https://github.com/jahala/umbel/releases/download/v${version}/${file}"
      sha256 "${sum}"`;
  };
  const block = (os: string): string => {
    const cpus = SYSTEMS.filter((system) => system.os === os).map(
      ({ cpu, target }) => `    on_${cpu} do\n${source(target)}\n    end`,
    );
    return `  on_${os} do\n${cpus.join('\n')}\n  end`;
  };
  return `class Umbel < Formula
  desc "Run and steer coding agents from any vendor as workers over tmux"
  homepage "https://github.com/jahala/umbel"
  version "${version}"
  license "MIT"

  depends_on "jq"
  depends_on "tmux"

${block('macos')}

${block('linux')}

  def install
    bin.install "umbel"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/umbel --version")
  end
end
`;
}

if (import.meta.main) process.stdout.write(formula(pkg.version, await Bun.stdin.text()));
