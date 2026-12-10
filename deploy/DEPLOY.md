# 部署到独立的 Ubuntu 服务器（普通用户，无 root）

场景：面板部署在一台**独立于 new-api** 的 Ubuntu 服务器上，以**普通用户**身份常驻运行。
服务因此做成 **systemd 用户服务**：只有你这一个普通用户、不占系统目录、CI 发布全程不需要 sudo。

> 想用 GitHub Actions 自动发布？先按本文第 2–3 步装一次，再看 [`CI-CD.md`](CI-CD.md)。

---

## 0. 先看清四个事实

| 事实 | 影响 |
|---|---|
| 零依赖 Node 服务，没有 `npm install` | 只要 Node ≥ 22，拷代码即可跑 |
| 服务常驻，但页面和 `newapi-guard` 都是手动触发 | 仍需常驻才能随时打开面板；不会在后台定时请求接口 |
| 面板本身**没有登录**，能添加 Key、能操作 new-api 渠道 | 公网暴露必须加 nginx Basic Auth |
| 面板和 new-api **不在同一台机器** | 恢复地址必须写公网 HTTPS 域名，且这台机器要能解析它 |

服务只监听 `127.0.0.1:8790`。这个默认值是对的，**不要改成 `0.0.0.0`**，对外统一走 nginx 反代。

数据在**运行用户**的 `~/.config/opencode/`：

| 文件 | 作用 |
|---|---|
| `opencode-go-accounts.json` | 账户池（完整 API Key），0600 |
| `newapi-guard.json` | new-api 地址、管理员 PAT、绑定表、恢复阈值，0600 |
| `newapi-guard-state.json` | 恢复状态（谁被禁用、冷却时间），丢失会 fail-closed |
| `newapi-guard.log` | 恢复动作日志，0600 |

**换程序版本不会动这些数据；换运行用户会丢数据。**

---

## 1. 前置：Node ≥ 22（这一步需要管理员）

普通用户装不了系统包，所以这一步用有 sudo 的账号做一次：

```bash
node -v 2>/dev/null || echo "未安装"
```

Ubuntu 24.04 自带 Node 18，**不够**（`server.js` 用全局 `fetch`）。装 22：

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs curl
node -v    # 应显示 v22.x 或更高
```

---

## 2. 把代码放到服务器

> **用 CI 部署的话跳过这一步**：CI 不需要服务器上有仓库副本，
> 它直接把发布包传过去执行。只有手工部署才需要下面的操作。

以**运行面板的那个普通用户**登录服务器（下文用 `ubuntu` 举例，按你的实际用户名替换）。

**方式一：scp（推荐，一次到位）** —— 在本机 PowerShell（项目目录）执行：

```powershell
ssh ubuntu@<服务器IP> "mkdir -p ~/opencode-dashboard-src"
scp -r server.js newapi-guard.js auth.js commandcode.js package.json public deploy `
    ubuntu@<服务器IP>:~/opencode-dashboard-src/
```

**方式二：git**

```bash
git clone https://github.com/yyw20040415-lang/opencode-dashboard ~/opencode-dashboard-src
```

> **坑：`newapi-guard.js`、`auth.js`、`commandcode.js` 必须一起入库。**
> `git clone` 缺任何一个，启动都会报 `Cannot find module './xxx'`（`server.js` 第 6–7 行就 require 它们）。
> 用 git 前先在本机 `git add newapi-guard.js auth.js commandcode.js deploy .github .gitignore && git commit && git push`。

---

## 3. 安装（普通用户执行，**不要 sudo**）

> **首选是让 CI 装**：配好 GitHub Actions 后，第一次 Run workflow 就会自动完成安装，
> 你连这一步都不用做。见 [`CI-CD.md`](CI-CD.md)。下面是手工安装方式。

```bash
cd ~/opencode-dashboard-src
DASHBOARD_ALLOWED_ORIGINS=dash.comum.top bash deploy/deploy.sh --local .
```

脚本以当前用户身份：复制程序到 `~/opencode-dashboard` → 建好 `~/.config/opencode`（700）→
写 `~/.config/systemd/user/opencode-dashboard.service` → 启动 → 用 `/api/health` 探活。
以后重复运行同一条命令就是“更新”（自动备份旧版，失败回滚）。

看到 `[deploy] 部署成功` 和一段 JSON 就成了。

**域名这步不能省**：`server.js` 的同源校验默认只认 `127.0.0.1`/`localhost`，
用域名打开时页面能显示，但「添加 Key」「保存设置」会 **403**。

| 变量 | 默认 | 说明 |
|---|---|---|
| `APP_DIR` | `~/opencode-dashboard` | 安装目录 |
| `PORT` | `8790` | 监听端口（仍只绑 127.0.0.1） |
| `DASHBOARD_ALLOWED_ORIGINS` | 空 | 用域名访问时填域名，只写主机名，多个逗号分隔 |
| `DASHBOARD_USER` | 空 | 登录账号；与密码哈希同时存在时启用内置登录 |
| `DASHBOARD_PASSWORD_HASH` | 空 | `node auth.js hash '密码'` 的输出，**不要填明文** |
| `DASHBOARD_SESSION_HOURS` | `12` | 会话有效期（小时），范围 1 分钟–168 小时 |
| `DASHBOARD_SESSION_SECRET` | 空 | `node auth.js secret` 的输出；留空则由账号 + 哈希派生 |

登录相关的四个值会写进 `~/.config/opencode/dashboard.env`（权限 600），由 systemd 的
`EnvironmentFile=` 读取，不会出现在 644 的 unit 文件里。

重装时如果没给这些变量，脚本会沿用 unit 里已有的值，不会把域名配置或端口清掉。

---

## 4. 让服务真正“常驻”（唯一需要 root 的一步）

用户级服务默认只在你登录期间活着。开一次 linger，它才会开机自启、退出登录也不停：

```bash
sudo loginctl enable-linger ubuntu     # 换成你的用户名
```

验证：

```bash
loginctl show-user ubuntu -p Linger    # Linger=yes
systemctl --user status opencode-dashboard --no-pager
curl -s http://127.0.0.1:8790/api/health
```

`home` 应该是 `/home/ubuntu`，`accountsFile` 指向 `/home/ubuntu/.config/opencode/...`。

> **坑**：非交互 SSH 里 `systemctl --user` 会报 `Failed to connect to bus`。
> 脚本已经自己补了 `XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS`，手工敲命令时也要带上：
> `export XDG_RUNTIME_DIR=/run/user/$(id -u)`

---

## 5. 访问面板（二选一）

### A. SSH 隧道 —— 先用这个验证，零配置

不用域名、不用证书、面板完全不出网：

```bash
ssh -L 8790:127.0.0.1:8790 ubuntu@<服务器IP>
```

浏览器打开 http://127.0.0.1:8790 。关掉 SSH 只是断开连接，服务照常跑。

### B. nginx + HTTPS + Basic Auth —— 长期使用

**① DNS**：加 A 记录 `dash.comum.top` → 这台服务器 IP。等解析生效再往下做，`certbot` 会去访问这个域名。

**② 装 nginx**：

```bash
sudo apt-get install -y nginx apache2-utils certbot python3-certbot-nginx
sudo systemctl status nginx --no-pager
sudo ss -lntp | grep -E ':(80|443)\s'       # 确认端口没被别的服务占着
```

**③ 先建登录口令，再放站点配置**。顺序不能反：`auth_basic_user_file` 指向的文件不存在时，
请求会直接 500，`nginx -t` 也不报错，很难查。

```bash
sudo htpasswd -c /etc/nginx/.htpasswd-dashboard yourname     # 会提示设密码

sudo cp ~/opencode-dashboard-src/deploy/nginx-opencode-dashboard.conf /etc/nginx/sites-available/opencode-dashboard
sudo sed -i 's/dash.example.com/dash.comum.top/g' /etc/nginx/sites-available/opencode-dashboard
sudo ln -sf /etc/nginx/sites-available/opencode-dashboard /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

此时 `http://dash.comum.top` 已经能打开（会要账号密码）。**先确认这一步通了，再申请证书**。

> 给的配置是 **HTTP 版**，故意没有 443 块：证书还没申请就写 `ssl_certificate`，
> `nginx -t` 会报 `cannot load certificate ... No such file or directory`，nginx 直接起不来。

**④ 申请证书**（certbot 会自动把这个文件改成 HTTPS 版并加 80→443 跳转，不用你手改）：

```bash
sudo certbot --nginx -d dash.comum.top
```

**⑤ 防火墙**（如果开了 ufw）：

```bash
sudo ufw allow 'Nginx Full'
```

**⑥ 验收**：

```bash
curl -I http://dash.comum.top        # 应 301 到 https
curl -I https://dash.comum.top       # 应 401（要求 Basic Auth，说明认证生效）
```

浏览器打开 `https://dash.comum.top`，输入账号密码即可。

> 如果你已有 `*.comum.top` 通配证书、不想用 certbot，配置文件末尾附了现成的 HTTPS 版本，取消注释改路径即可。

反代配置里两条不能删：`proxy_set_header Host $host`（同源校验依赖原始域名）和
`proxy_buffering off`（`/api/monitor/stream` 是 SSE，开了缓冲卡片就不会逐个刷新）。

---

## 6. 面板与 new-api 不同机：恢复怎么填

面板在另一台服务器，new-api 在 `api.comum.top`，所以**不能**填 `127.0.0.1`。

**设置 → new-api 地址填**：

```
https://api.comum.top
```

填完点「保存并测试」。这一步会同时验证：

- 这台机器的 DNS 能不能解析 `api.comum.top`
- 出网到 443 是否通
- PAT 是否有效、是否有「读取渠道 + 运维渠道」权限

先在 shell 里确认前两项，能省掉很多来回：

```bash
getent hosts api.comum.top
curl -I https://api.comum.top
```

> **改动地址会清空已有绑定**，第一次就填对。
> 代码里 HTTP 只允许 loopback，所以这里**必须**是 `https://`；填 `http://` 会被拒绝，这是对的。
> 如果 `curl` 通但面板报 `ENOTFOUND` / `EAI_AGAIN`，是这台机器的 DNS 或出口代理问题，
> 不要去改地址（改了会清空绑定和恢复状态）。

---

## 7. 从 Windows 迁移已有数据（可选）

想让服务器直接接管你本机已配好的 Key 和恢复配置，把**三份**一起传（以 `ubuntu` 用户为例）：

```bash
# 服务器
mkdir -p ~/.config/opencode
```

```powershell
# Windows PowerShell，把用户名和 IP 换成你的
$src = "$env:USERPROFILE\.config\opencode"
scp "$src\opencode-go-accounts.json" "$src\newapi-guard.json" "$src\newapi-guard-state.json" `
    ubuntu@<服务器IP>:~/.config/opencode/
```

- `opencode-go-accounts.json`：账户池
- `newapi-guard.json`：new-api 地址、PAT、绑定表
- `newapi-guard-state.json`：**丢了它，已经被守卫禁用的渠道不会自动恢复**（fail-closed），只能人工处理

传完 `chmod 600 ~/.config/opencode/*.json`，再跑一次第 3 步。

---

## 8. 日常运维（全部不需要 sudo）

```bash
systemctl --user status opencode-dashboard
journalctl --user -u opencode-dashboard -f
systemctl --user restart opencode-dashboard
systemctl --user stop opencode-dashboard

# 更新代码（手工方式；用 CI 的话 push 即可）
bash ~/opencode-dashboard-src/deploy/deploy.sh --local .

# 备份（一个目录含全部密钥与配置）
tar czf ~/dashboard-backup-$(date +%F).tar.gz -C ~/.config opencode
```

---

## 9. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `Cannot find module './newapi-guard'` | git 部署但该文件没提交 | 补提交，或用 scp |
| `fetch is not defined` / 启动即崩 | Node < 22 | 用管理员装 Node 22（第 1 步） |
| 页面能开，但点「添加 Key」「保存设置」报 403 | 域名不在同源白名单 | 带 `DASHBOARD_ALLOWED_ORIGINS=<域名>` 重跑 `deploy/deploy.sh` |
| `Failed to connect to bus: No such file or directory` | 非交互 SSH 缺 `XDG_RUNTIME_DIR` | `export XDG_RUNTIME_DIR=/run/user/$(id -u)` |
| 退出登录后面板就没了 / 重启后不自启 | 没开 linger | `sudo loginctl enable-linger <用户>` |
| 卡片一直转圈、不逐个亮起 | 反代开了缓冲 | nginx 加 `proxy_buffering off;` |
| 502 Bad Gateway | 服务没起 / 端口不一致 | `systemctl --user status`；核对 unit 与 nginx 的 `proxy_pass` |
| `EADDRINUSE` | 8790 被占用 | `ss -lntp \| grep 8790`；或 `PORT=8800 bash deploy/deploy.sh --local .` |
| 恢复检查报 `ENOTFOUND` / `EAI_AGAIN` | 这台机器的 DNS 解析不了 new-api 域名 | `getent hosts api.comum.top`；查 DNS/代理，**别改地址** |
| `EACCES` 写账户文件 | 文件属主不是运行用户 | `chown -R $(id -un) ~/.config/opencode` |
| `Failed to set up mount namespacing` | unit 里的 `ProtectSystem` / `PrivateTmp` 在该内核被 AppArmor 限制 | 默认已注释掉；如果你手动开了，先关掉再重启 |

排错三连：

```bash
journalctl --user -u opencode-dashboard -n 50 --no-pager
curl -s http://127.0.0.1:8790/api/health
curl -s -o /dev/null -w '%{http_code}\n' https://dash.comum.top/
```

---

## 10. 安全检查清单

- [ ] `ss -lntp | grep 8790` 显示 `127.0.0.1:8790`（不是 `0.0.0.0`）
- [ ] 对外只有 nginx 的 80/443，443 有证书
- [ ] nginx 配了 `auth_basic`，密码不是弱口令
- [ ] `~/.config/opencode` 是 700，里面的 json 是 600
- [ ] 服务以普通用户运行（`ps -o user= -p $(systemctl --user show -p MainPID --value opencode-dashboard)`）
- [ ] `HOST` 没改成 `0.0.0.0`
- [ ] 备份文件本身当密钥对待（里面是明文 Key）
- [ ] PAT 只存在服务器上，且权限最小

---

## 11. 卸载

```bash
systemctl --user disable --now opencode-dashboard
rm -f ~/.config/systemd/user/opencode-dashboard.service
systemctl --user daemon-reload
rm -rf ~/opencode-dashboard ~/opencode-dashboard.previous
# 数据按需保留
rm -rf ~/.config/opencode
sudo loginctl disable-linger $(id -un)    # 不需要常驻了再关
```
