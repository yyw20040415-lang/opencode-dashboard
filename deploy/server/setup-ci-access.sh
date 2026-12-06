#!/usr/bin/env bash
# 一次性：给 GitHub Actions 配 SSH 访问（普通用户，不需要 root、不需要 sudoers）
#
# 用法（在服务器上，以**运行面板的那个普通用户**执行，不要 sudo）：
#   bash deploy/server/setup-ci-access.sh 'ssh-ed25519 AAAAC3Nza... github-actions'
#
# 只做两件事：
#   1. 把 CI 公钥追加到 ~/.ssh/authorized_keys，带 restrict 限制（禁 pty / 转发 / agent）
#   2. 检查 linger（没有就打印需要 root 的那一条命令）
#
# 发布脚本不用装：每次都由 CI 从发布包里带过来执行，所以改了脚本也不用重跑这个。
set -euo pipefail

PUBKEY="${1:-}"
AUTH="$HOME/.ssh/authorized_keys"

[ "$(id -u)" -ne 0 ] || { echo "不要用 sudo 运行：这是给普通用户自己配的" >&2; exit 1; }
if [ -z "$PUBKEY" ]; then
  echo "用法: bash $0 'ssh-ed25519 AAAA... github-actions'" >&2
  echo "公钥在本地生成：ssh-keygen -t ed25519 -C github-actions -f ~/.ssh/ocdash_deploy -N ''" >&2
  exit 1
fi
case "$PUBKEY" in
  ssh-*|ecdsa-*) ;;
  *) echo "看起来不像公钥（应以 ssh-ed25519 / ssh-rsa 开头）：$PUBKEY" >&2; exit 1 ;;
esac

install -d -m 700 "$HOME/.ssh"
touch "$AUTH"
chmod 600 "$AUTH"

KEYBODY="$(printf '%s' "$PUBKEY" | awk '{print $2}')"
if grep -qF "$KEYBODY" "$AUTH" 2>/dev/null; then
  echo "该公钥已在 $AUTH 中，跳过"
else
  printf 'restrict %s\n' "$PUBKEY" >> "$AUTH"
  echo "已追加到 $AUTH"
fi

LINGER="$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || echo unknown)"
if [ "$LINGER" = "yes" ]; then
  echo "linger 已开启：服务开机自启、退出登录也不停"
else
  echo
  echo "还需要用管理员账号执行一次（否则重启服务器后面板不会自己起来）："
  echo "    sudo loginctl enable-linger $(id -un)"
fi

echo
echo "接下来：把 4 个 Secrets 配好，然后手动 Run workflow。"
echo "详见 deploy/CI-CD.md"
