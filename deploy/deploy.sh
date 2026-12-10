#!/usr/bin/env bash
# 统一入口：安装 / 发布 OpenCode 用量面板（普通用户运行，全程不需要 sudo）
#
# 两种调用方式：
#   1) GitHub Actions（推荐）：CI 把发布包传到服务器临时目录，再运行包内的本脚本
#        tar -czf - server.js newapi-guard.js auth.js commandcode.js package.json public README.md deploy deploy.env | \
#          ssh user@host 'INBOX=$(mktemp -d); tar -xzf - -C "$INBOX" && bash "$INBOX/deploy/deploy.sh" "$INBOX"'
#   2) 手工：在仓库根目录
#        bash deploy/deploy.sh --local .
#
# 首次运行时自动完成安装（建目录、写 systemd 用户单元、启动）；
# 之后再运行就是发布（备份旧版 → 替换 → 重启 → 健康检查，失败自动回滚）。
#
# 可选配置（优先级：环境变量 > 发布包里的 deploy.env > 已存在的 unit）：
#   DASHBOARD_ALLOWED_ORIGINS  允许写操作的域名，逗号分隔（用 nginx 域名访问时必填）
#   DASHBOARD_USER             登录账号（配置后启用面板内置登录）
#   DASHBOARD_PASSWORD_HASH    密码的 scrypt 哈希（node auth.js hash '密码'）
#   DASHBOARD_SESSION_HOURS    会话有效期（小时），默认 12
#   DASHBOARD_SESSION_SECRET   会话签名密钥（node auth.js secret）
#   PORT                       监听端口，默认 8790（仅 127.0.0.1）
#   APP_DIR                    安装目录，默认 ~/opencode-dashboard
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/opencode-dashboard}"
PREV_DIR="${PREV_DIR:-$HOME/opencode-dashboard.previous}"
SERVICE="opencode-dashboard"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_PATH="$UNIT_DIR/$SERVICE.service"
CONF_DIR="$HOME/.config/opencode"
DASHBOARD_ENV="$CONF_DIR/dashboard.env"
PAYLOAD=(server.js newapi-guard.js auth.js commandcode.js package.json README.md public)
REQUIRED=(server.js newapi-guard.js auth.js commandcode.js package.json public/index.html public/app.js public/login.html public/styles.css deploy/opencode-dashboard.user.service)
AUTH_VARS=(DASHBOARD_USER DASHBOARD_PASSWORD_HASH DASHBOARD_SESSION_HOURS DASHBOARD_SESSION_SECRET)

log()  { printf '\033[1;32m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[deploy]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[deploy] 失败:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 1
}

# ---------- 定位发布目录 ----------
case "${1:-}" in
  --local) SRC="$(cd "${2:-.}" && pwd)" ;;
  "")      usage ;;
  *)       SRC="$(cd "$1" && pwd)" ;;
esac

[ "$(id -u)" -ne 0 ] || fail "必须以普通用户运行（不要 sudo）。服务本来就该以普通用户跑。"
[ -d "$SRC" ] || fail "发布目录不存在：$SRC"
for f in "${REQUIRED[@]}"; do
  [ -f "$SRC/$f" ] || fail "发布目录缺少 $f，已中止（现有版本未改动）"
done

# systemctl --user 在非交互 SSH 会话里需要这两个变量
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
fi
command -v systemctl >/dev/null 2>&1 || fail "找不到 systemctl，需要 systemd（Ubuntu 默认有）"
[ -d "$XDG_RUNTIME_DIR" ] || fail "找不到 $XDG_RUNTIME_DIR。用管理员执行一次 sudo loginctl enable-linger $(id -un) 后重试"

# ---------- 配置：环境变量 > deploy.env > 现有 unit ----------
read_env_file() {
  [ -f "$SRC/deploy.env" ] || return 0
  if [ -z "${DASHBOARD_ALLOWED_ORIGINS:-}" ]; then
    DASHBOARD_ALLOWED_ORIGINS="$(sed -n 's/^DASHBOARD_ALLOWED_ORIGINS=//p' "$SRC/deploy.env" | head -1)"
  fi
  if [ -z "${PORT:-}" ]; then
    PORT="$(sed -n 's/^PORT=//p' "$SRC/deploy.env" | head -1)"
  fi
  # 登录相关：允许用环境变量覆盖，否则取发布包里的值
  local key value
  for key in "${AUTH_VARS[@]}"; do
    eval "value=\${$key:-}"
    if [ -z "$value" ]; then
      value="$(sed -n "s/^$key=//p" "$SRC/deploy.env" | head -1)"
      [ -n "$value" ] && export "$key=$value"
    fi
  done
  return 0
}
read_unit_value() {
  if [ -f "$UNIT_PATH" ]; then sed -n "s/^Environment=$1=//p" "$UNIT_PATH" | head -1; fi
  return 0
}

read_env_file
# 没显式给值就沿用已安装的配置，避免把域名白名单 / 端口冲掉
if [ -z "${DASHBOARD_ALLOWED_ORIGINS:-}" ]; then DASHBOARD_ALLOWED_ORIGINS="$(read_unit_value DASHBOARD_ALLOWED_ORIGINS || true)"; fi
if [ -z "${PORT:-}" ]; then PORT="$(read_unit_value PORT || true)"; fi
PORT="${PORT:-8790}"
DASHBOARD_ALLOWED_ORIGINS="${DASHBOARD_ALLOWED_ORIGINS:-}"

# ---------- Node >= 22 ----------
if ! command -v node >/dev/null 2>&1; then
  fail "没有 node。请用管理员账号装一次 Node >= 22：
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
装完 node -v 确认后，重跑本脚本。"
fi
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$node_major" -ge 22 ] 2>/dev/null || fail "当前 Node 是 $(node -v)，需要 >= 22（server.js 用全局 fetch）。装法见上。"
NODE_BIN="$(command -v node)"
command -v curl >/dev/null 2>&1 || fail "没有 curl，无法做健康检查：sudo apt-get install -y curl"

echo "  发布目录 : $SRC"
echo "  运行用户 : $(id -un) ($(id -u))"
echo "  安装目录 : $APP_DIR"
echo "  监听端口 : 127.0.0.1:$PORT"
echo "  域名白名单: ${DASHBOARD_ALLOWED_ORIGINS:-（空，仅本机可写）}"
if [ -n "${DASHBOARD_USER:-}" ] && [ -n "${DASHBOARD_PASSWORD_HASH:-}" ]; then
  echo "  登录     : 已启用，用户 ${DASHBOARD_USER}，会话 ${DASHBOARD_SESSION_HOURS:-12} 小时"
else
  echo "  登录     : 未配置（仅本机可用）"
fi
echo "  Node     : $(node -v)"
echo

FIRST_INSTALL=0
[ -d "$APP_DIR" ] || FIRST_INSTALL=1

# ---------- 备份 ----------
if [ "$FIRST_INSTALL" -eq 0 ]; then
  log "备份当前版本 -> $PREV_DIR"
  rm -rf "$PREV_DIR"
  cp -a "$APP_DIR" "$PREV_DIR"
fi

rollback() {
  if [ -d "$PREV_DIR" ]; then
    log "回滚到上一版"
    find "$APP_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    cp -a "$PREV_DIR/." "$APP_DIR/"
    systemctl --user restart "$SERVICE" || true
  else
    warn "首次安装，没有可回滚的版本"
  fi
}

# ---------- 程序文件 ----------
if [ "$FIRST_INSTALL" -eq 1 ]; then log "首次安装：$APP_DIR"; else log "替换程序文件"; fi
mkdir -p "$APP_DIR"
find "$APP_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
for item in "${PAYLOAD[@]}"; do
  if [ -e "$SRC/$item" ]; then
    cp -a "$SRC/$item" "$APP_DIR/"
  fi
done
[ -d "$APP_DIR/public" ] || fail "复制失败：$APP_DIR/public 不存在"

# ---------- 配置目录 ----------
log "准备配置目录 $CONF_DIR"
install -d -m 700 "$CONF_DIR"
find "$CONF_DIR" -maxdepth 1 -type f -exec chmod 600 {} + 2>/dev/null || true

# 登录配置写进 0600 的环境文件，不进 644 的 unit（unit 会被 systemctl show 打印出来）
if [ -n "${DASHBOARD_USER:-}${DASHBOARD_PASSWORD_HASH:-}${DASHBOARD_SESSION_HOURS:-}${DASHBOARD_SESSION_SECRET:-}" ]; then
  log "写入登录配置 $DASHBOARD_ENV"
  : > "$DASHBOARD_ENV"
  for key in "${AUTH_VARS[@]}"; do
    eval "value=\${$key:-}"
    # 去掉粘贴时可能带上的 CR/LF，否则 systemd 解析会错位
    value="$(printf '%s' "$value" | tr -d '\r\n')"
    [ -n "$value" ] && printf '%s=%s\n' "$key" "$value" >> "$DASHBOARD_ENV"
  done
  chmod 600 "$DASHBOARD_ENV"
else
  warn "没有登录配置：面板不会对外提供登录，只建议在 127.0.0.1 使用"
fi

# ---------- systemd 用户单元 ----------
# sed 的替换文本里 | 和 & 有特殊含义，直接拒绝，避免写坏 unit
case "$DASHBOARD_ALLOWED_ORIGINS$PORT$NODE_BIN$APP_DIR" in
  *'|'*|*'&'*) fail "配置值里不能包含 | 或 &：$DASHBOARD_ALLOWED_ORIGINS / $PORT / $NODE_BIN / $APP_DIR" ;;
esac
install -d -m 700 "$UNIT_DIR"
log "写入 $UNIT_PATH"
sed -e "s|__PORT__|$PORT|g" \
    -e "s|__NODE__|$NODE_BIN|g" \
    -e "s|__APP_DIR__|$APP_DIR|g" \
    -e "s|__ORIGINS__|$DASHBOARD_ALLOWED_ORIGINS|g" \
    "$SRC/deploy/opencode-dashboard.user.service" > "$UNIT_PATH"
chmod 644 "$UNIT_PATH"

log "重启 $SERVICE"
if ! systemctl --user daemon-reload || ! systemctl --user enable "$SERVICE" >/dev/null 2>&1; then
  warn "daemon-reload / enable 有问题，继续尝试启动"
fi
if ! systemctl --user restart "$SERVICE"; then
  rollback
  fail "启动失败，已回滚。用 journalctl --user -u $SERVICE -n 50 看原因"
fi

# ---------- 健康检查 ----------
# 用 /healthz：启用登录后 /api/health 会返回 401，curl -f 会误判为失败
log "健康检查 http://127.0.0.1:$PORT/healthz"
healthy=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then healthy=1; break; fi
  sleep 1
done
if [ "$healthy" -ne 1 ]; then
  journalctl --user -u "$SERVICE" -n 40 --no-pager || true
  rollback
  fail "健康检查没通过，已回滚"
fi

log "部署成功"
curl -sS "http://127.0.0.1:$PORT/healthz" | sed 's/^/  /'
echo

# ---------- 首次安装后的提示 ----------
if [ "$FIRST_INSTALL" -eq 1 ]; then
  if [ ! -f "$CONF_DIR/opencode-go-accounts.json" ]; then
    warn "还没有账户文件：$CONF_DIR/opencode-go-accounts.json"
    warn "面板开始是空的，打开页面点「＋ 添加 Key」即可。"
  fi
  echo "  查看状态 : systemctl --user status $SERVICE"
  echo "  实时日志 : journalctl --user -u $SERVICE -f"
fi

# ---------- 唯一需要 root 的一步 ----------
LINGER="$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || echo unknown)"
if [ "$LINGER" != "yes" ]; then
  echo
  warn "还没开 linger：现在退出登录服务会停，服务器重启也不会自动拉起。"
  echo "  用管理员账号执行一次："
  echo "      sudo loginctl enable-linger $(id -un)"
fi
