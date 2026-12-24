#!/bin/bash
# rustwarp の開発で増える、作り直せるキャッシュだけを定期的に消す。
# launchd（com.rustwarp.disk-guard）から15分ごとに実行される。
#
# 消すもの（ソース、git、node_modules、reference/ には触らない）:
#   - 毎回: 使われていない cargo target の incremental キャッシュ（3GB を超えた target のみ）
#   - 空きが SOFT_GB 未満: 使われていない target を丸ごと（5GB 超）、npm のキャッシュ
#   - 空きが HARD_GB 未満: 使われていない target をすべて、~/.cargo/registry/src
# 「使われていない」= その target を最近10分間誰も書いておらず、そのツリーで cargo/rustc/npm/node が動いていない。

set -u
REPO="/Users/dia/.t3/projects/fastwarp"
LOG="$HOME/Library/Logs/rustwarp-disk-guard.log"
SOFT_GB="${SOFT_GB:-80}"
HARD_GB="${HARD_GB:-40}"
PATH="/opt/homebrew/bin:$HOME/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin"

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }
free_gb() { df -g /System/Volumes/Data | awk 'NR==2{print $4}'; }
size_gb() { du -sg "$1" 2>/dev/null | awk '{print $1}'; }

# ツリーで何かのビルドやインストールが動いているか
busy() {
  local tree="$1"
  # コマンドラインにツリーのパスを含むもの
  if ps -Ao command= | grep -E 'cargo|rustc|npm|node|wasm-bindgen|vite|webpack' | grep -v grep | grep -qF "$tree"; then
    return 0
  fi
  # カレントディレクトリがツリーの中にあるビルド系プロセス。
  # node は常駐の MCP サーバーなども多いので、ビルド・インストール系のコマンドのときだけ数える。
  local pid cmd
  while IFS= read -r pid; do
    cmd=$(ps -o command= -p "$pid" 2>/dev/null)
    case "$cmd" in
      *cargo*|*rustc*|*wasm-bindgen*|*npm*|*vite*|*webpack*|*esbuild*|*install.js*|*playwright*) return 0 ;;
    esac
  done < <(lsof -a -d cwd -Fpn -c cargo -c rustc -c npm -c node -c wasm-bind 2>/dev/null \
            | awk -v t="$tree" '/^p/{p=substr($0,2)} /^n/{if (index(substr($0,2), t)==1) print p}')
  return 1
}

# 直近10分に書き込みがあれば使用中とみなす
recently_written() {
  [ -n "$(find "$1" -maxdepth 3 -mmin -10 -print -quit 2>/dev/null)" ]
}

idle_target() {
  local tree="$1" target="$1/target"
  [ -d "$target" ] || return 1
  busy "$tree" && return 1
  recently_written "$target" && return 1
  return 0
}

remove() {
  local path="$1" why="$2" before
  before=$(size_gb "$path")
  rm -rf "$path" && log "removed ${before}G $path ($why)"
}

trees=()
while IFS= read -r line; do
  case "$line" in worktree\ *) trees+=("${line#worktree }") ;; esac
done < <(git -C "$REPO" worktree list --porcelain 2>/dev/null)

free=$(free_gb)
log "start free=${free}G trees=${#trees[@]}"

for tree in "${trees[@]}"; do
  target="$tree/target"
  idle_target "$tree" || continue
  tsize=$(size_gb "$target")
  if [ "$free" -lt "$HARD_GB" ]; then
    remove "$target" "free<${HARD_GB}G"
  elif [ "$free" -lt "$SOFT_GB" ] && [ "${tsize:-0}" -ge 5 ]; then
    remove "$target" "free<${SOFT_GB}G and target>=5G"
  elif [ "${tsize:-0}" -ge 3 ]; then
    for inc in "$target"/*/incremental "$target"/*/*/incremental; do
      [ -d "$inc" ] && remove "$inc" "incremental cache"
    done
  fi
done

free=$(free_gb)
if [ "$free" -lt "$SOFT_GB" ]; then
  if ! pgrep -qf 'npm (ci|install|i )|npm-cli|install.js'; then
    before=$(size_gb "$HOME/.npm/_cacache")
    npm cache clean --force >/dev/null 2>&1 && log "npm cache cleaned (${before}G)"
  else
    log "npm busy; skipped npm cache"
  fi
fi

free=$(free_gb)
if [ "$free" -lt "$HARD_GB" ]; then
  if ! pgrep -q cargo; then
    remove "$HOME/.cargo/registry/src" "free<${HARD_GB}G"
  fi
  osascript -e "display notification \"空きが ${free}GB です。rustwarp のキャッシュを削除しました\" with title \"rustwarp disk guard\"" 2>/dev/null
fi

log "end free=$(free_gb)G"
