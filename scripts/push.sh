#!/bin/sh
# 推送 dsh-connect-workbuddy-lanes 到自建 Gitea，两个入口互为备份、自动切换。
#
#   ./scripts/push.sh                # 推 main，默认先试 8043 再试 443
#   ./scripts/push.sh <branch>       # 推指定分支
#   PREFER=443 ./scripts/push.sh     # 先试 443
#
# 背景：git.jianxiao.net 的两个入口可用性会来回切换（同一分钟内都能反过来），
# 所以不写死某一个：先探测再选，推送失败就换另一个。
#
# 凭据在 /workspace/DSH/.secrets/git-credentials，两个入口各一条，由
# /workspace/DSH/.gitconfig 的 credential.helper 自动命中，脚本不碰 token。
#
# 推完必须核对：远端 HEAD 要等于本地 HEAD。Gitea 的两个入口与任何下游镜像
# 都可能滞后，「push 返回 0」不等于「远端已经是你推的那个 commit」。

set -eu

REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
BRANCH="${1:-main}"
PREFER="${PREFER:-8043}"

REPO_PATH="liuxiaomu/dsh-connect-workbuddy-lanes"
# 探测用不带 .git 的仓库页：Gitea 对 .git 路径的响应不如页面稳定，
# 曾出现「探测 200、push 立刻拒连」的误判。
PAGE_8043="https://git.jianxiao.net:8043/$REPO_PATH"
PAGE_443="https://git.jianxiao.net/$REPO_PATH"
URL_8043="$PAGE_8043.git"
URL_443="$PAGE_443.git"

GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-/workspace/DSH/.gitconfig}"
export GIT_CONFIG_GLOBAL
export GIT_TERMINAL_PROMPT=0
export GIT_HTTP_LOW_SPEED_LIMIT="${GIT_HTTP_LOW_SPEED_LIMIT:-1000}"
export GIT_HTTP_LOW_SPEED_TIME="${GIT_HTTP_LOW_SPEED_TIME:-60}"

probe() {
  code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 "$1" 2>/dev/null || echo 000)
  [ "$code" = "200" ]
}

try_push() {
  label=$1 url=$2
  printf '→ 尝试 %s\n' "$label"
  if git -C "$REPO_DIR" push "$url" "$BRANCH" 2>&1; then
    printf '✓ 推送成功（%s）\n' "$label"
    return 0
  fi
  printf '✗ %s 推送失败\n\n' "$label"
  return 1
}

if [ "$PREFER" = "443" ]; then ORDER="443 8043"; else ORDER="8043 443"; fi

printf '仓库：%s\n分支：%s\n\n' "$REPO_DIR" "$BRANCH"

pushed=0
for side in $ORDER; do
  case $side in
    8043) page=$PAGE_8043; url=$URL_8043 ;;
    443)  page=$PAGE_443;  url=$URL_443  ;;
  esac
  if probe "$page"; then
    if try_push "$side" "$url"; then pushed=$side; break; fi
  else
    printf '· %s 入口不可达，跳过\n' "$side"
  fi
done

[ "$pushed" != "0" ] || { printf '\n两个入口都失败。\n'; exit 1; }

# 核对：远端 HEAD 必须等于本地 HEAD
local_head=$(git -C "$REPO_DIR" rev-parse "$BRANCH")
remote_head=$(git -C "$REPO_DIR" ls-remote "$url" "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
printf '\n本地 %s\n远端 %s\n' "$local_head" "$remote_head"
if [ "$local_head" = "$remote_head" ]; then
  printf '✓ 核对通过\n'
else
  printf '✗ 远端与本地不一致，请稍后重试或手动检查\n'
  exit 1
fi
