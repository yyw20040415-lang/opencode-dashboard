# GitHub Actions 自动部署

**CI 负责全部部署动作**：首次安装、后续更新、失败回滚，都在流水线里完成。
服务器上不需要预先放任何脚本 —— 执行入口 `deploy/deploy.sh` 每次都从发布包里读，永远是最新版本。

```
本地 git push main
   │
   ▼
GitHub Actions：node --check → 打包 tar.gz
   │  SSH（普通用户，全程无 sudo）
   ▼
服务器：解包到临时目录 → 直接运行包里的 deploy/deploy.sh
   │  首次：建目录 + 写 systemd 用户单元 + 启动
   │  之后：备份 → 替换 ~/opencode-dashboard → systemctl --user restart
   ▼
健康检查 /api/health ──失败──▶ 自动回滚
```

## 你只需要做三件机器人做不了的事

这三件事都只做一次，且都需要管理员权限：

| # | 事情 | 为什么必须手动 |
|---|---|---|
| 1 | 把 CI 公钥放进 `~/.ssh/authorized_keys` | CI 还没有权限进来 |
| 2 | 装 Node ≥ 22（`sudo apt`） | 普通用户装不了系统包 |
| 3 | `sudo loginctl enable-linger <用户>` | 普通用户改不了自己的 linger |

除此之外**全部由 CI 完成**，包括第一次安装。

---

## 1. 先把仓库补全（不做这步，第一次流水线必挂）

`newapi-guard.js` 现在**还没进 Git**，而 `server.js` 第一行就 require 它。
CI 从仓库打包，不提交就等于发布一个起不来的版本（而且会被自动回滚掩盖，容易查半天）。

本机仓库根目录：

```bash
git status --short        # 确认 newapi-guard.js 是 ??，deploy/ 和 .github/ 是新增

git add server.js newapi-guard.js package.json README.md .gitignore
git add public
git add deploy .github

git rm --cached dashboard.log 2>/dev/null || true   # 之前误提交的日志

git commit -m "chore: CI/CD 一键部署（systemd 用户服务）"
git push origin main
```

推完到 GitHub 上确认能看到：`newapi-guard.js`、`deploy/deploy.sh`、`.github/workflows/deploy.yml`。

---

## 2. 装 Node ≥ 22（一次性，需要 sudo）

用**运行面板的那个普通用户**执行（`sudo apt` 不会改变服务运行身份）：

```bash
node -v 2>/dev/null || echo "未安装"     # Ubuntu 24.04 自带 18，不够

curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs curl
node -v                                  # 需要 v22.x 或更高
```

`curl` 用来做健康检查，一起装掉。

---

## 3. 放 CI 公钥（一次性）

**本机**生成专用密钥：

```powershell
ssh-keygen -t ed25519 -C github-actions -f "$env:USERPROFILE\.ssh\ocdash_deploy" -N '""'
Get-Content "$env:USERPROFILE\.ssh\ocdash_deploy.pub"
```

**服务器**上，用运行面板的普通用户（**不要 sudo**），把上面的公钥贴进命令：

```bash
install -d -m 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
echo 'restrict ssh-ed25519 AAAA...你的公钥... github-actions' >> ~/.ssh/authorized_keys
sudo loginctl enable-linger "$(id -un)"
```

`restrict` 会禁掉 pty、端口转发和 agent 转发，只保留执行命令的能力。

> **不需要上传任何脚本。** 部署入口 `deploy/deploy.sh` 每次都由 CI 随发布包送过来执行，
> 所以服务器上除公钥外是零预置的，改了部署脚本也不用回来重新安装。
>
> 如果你更喜欢用脚本做这一步，仓库里有一个只做同样两件事的小工具：
> `bash deploy/server/setup-ci-access.sh 'ssh-ed25519 AAAA... github-actions'`

---

## 4. 配置 GitHub Secrets 和一个变量

**Secrets**（Settings → Secrets and variables → Actions → **Secrets**）：

| Secret | 值 |
|---|---|
| `DASHBOARD_SSH_HOST` | 服务器 IP（或 SSH 用的域名） |
| `DASHBOARD_SSH_USER` | 运行面板的普通用户，如 `ubuntu` |
| `DASHBOARD_SSH_KEY` | 私钥**全文**（`-----BEGIN OPENSSH PRIVATE KEY-----` 到结尾） |
| `DASHBOARD_SSH_HOST_KEY` | `ssh-keyscan -t ed25519 <服务器IP>` 的**整行输出** |

**变量**（同一个页面的 **Variables** 标签，不是 Secrets）：

| Variable | 值 |
|---|---|
| `DASHBOARD_ALLOWED_ORIGINS` | `dash.comum.cn`（你的面板域名，不带协议和端口） |
| `DASHBOARD_USER` | 登录账号，如 `comum-admin` |
| `DASHBOARD_SESSION_HOURS` | `12` |

**Secrets**（登录相关，必须放 Secrets）：

| Secret | 值 |
|---|---|
| `DASHBOARD_PASSWORD_HASH` | `node auth.js hash '密码'` 的输出 |
| `DASHBOARD_SESSION_SECRET` | `node auth.js secret` 的输出 |

四个值由 workflow 写进 `deploy.env` 随包上传，`deploy.sh` 再落到服务器
`~/.config/opencode/dashboard.env`（600）。workflow 不再 `cat` 这个文件。
只配了 `DASHBOARD_USER` 没配哈希时，登录不会启用，Actions 日志里会出现一条 warning。

域名不是机密，用 Variable 就行，日志里也能看见，方便排查。
留空也能部署，但那样只有 `127.0.0.1` 能执行写操作 —— 用域名打开时「添加 Key」「保存设置」会 403。

生成 host key：

```bash
ssh-keyscan -t ed25519 203.0.113.10
# 203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA...
```

`DASHBOARD_SSH_HOST` 必须和 host key 里的主机名一致（用 IP 就连 IP）。
SSH 端口不是 22 就在 workflow 的 ssh 命令里加 `-p <端口>`。

---

## 5. 跑第一次

**手动触发**：Actions → **Deploy dashboard** → **Run workflow**。

第一次会顺带完成安装，日志里应出现：

```
[deploy] 首次安装：/home/ubuntu/opencode-dashboard
[deploy] 健康检查 http://127.0.0.1:8790/api/health
[deploy] 部署成功
```

之后正常 `git push` 即可。workflow 带 `paths` 过滤：只改文档不触发；
改 `server.js` / `newapi-guard.js` / `auth.js` / `commandcode.js` / `public/**` / `deploy/**` 才触发。
空提交（`git commit --allow-empty`）**不会**触发。

服务器上核对：

```bash
systemctl --user status opencode-dashboard --no-pager
journalctl --user -u opencode-dashboard -n 30 --no-pager
curl -s http://127.0.0.1:8790/api/health
```

---

## 6. 配 nginx（一次性）

面板这时已经在 `127.0.0.1:8790` 跑着了，对外还需要这一层。**这台服务器原本没有 nginx**，所以要按顺序来。

**① DNS**：加 A 记录 `dash.comum.top` → 这台服务器 IP，等生效。

**② 装 nginx 并建登录口令**：

```bash
sudo apt-get install -y nginx apache2-utils certbot python3-certbot-nginx
sudo ss -lntp | grep -E ':(80|443)\s'        # 确认端口没被占用

# 先建口令文件：它不存在时请求会 500，而 nginx -t 不会报错，很难查
sudo htpasswd -c /etc/nginx/.htpasswd-dashboard yourname
```

**③ 放站点配置**（给的是 **HTTP 版**，先跑通 80）：

```bash
sudo cp ~/opencode-dashboard-src/deploy/nginx-opencode-dashboard.conf /etc/nginx/sites-available/opencode-dashboard
sudo sed -i 's/dash.example.com/dash.comum.top/g' /etc/nginx/sites-available/opencode-dashboard
sudo ln -sf /etc/nginx/sites-available/opencode-dashboard /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

**④ 先确认 HTTP 通了再申请证书**：

```bash
curl -I http://dash.comum.top          # 应 401（要求 Basic Auth = 认证已生效）
```

> 为什么不一开始就配 443：证书还没申请时 `ssl_certificate` 指向的文件不存在，
> `nginx -t` 会直接失败，nginx 起不来。配置里故意不放 443 块。

**⑤ 申请证书**（certbot 自动改配置加 HTTPS + 跳转）：

```bash
sudo certbot --nginx -d dash.comum.top
curl -I https://dash.comum.top         # 应 401
```

**⑥ 防火墙**（如果开了 ufw）：`sudo ufw allow 'Nginx Full'`

面板自己没有登录，`auth_basic` 这层不能省。
反代里两条不能删：`proxy_set_header Host $host`（同源校验依赖）和
`proxy_buffering off`（SSE，开了缓冲卡片不会逐个刷新）。

> 已装 nginx 会自带 `sites-enabled/default`，它占 80 的 `default_server`；
> 我们的站点用精确 `server_name` 匹配，不冲突，`default` 留着兜底即可。
> 有通配证书不想用 certbot 的话，配置文件末尾附了现成的 HTTPS 版本。

---

## 7. 配 new-api 恢复（面板与 new-api 不同机）

面板在这台服务器，new-api 在另一台，所以**不能填 127.0.0.1**。

**设置 → new-api 地址**：`https://api.comum.top`

先确认这台机器能解析、能出网：

```bash
getent hosts api.comum.top
curl -I https://api.comum.top
```

`curl` 通但面板报 `ENOTFOUND` / `EAI_AGAIN` → DNS 或出口代理问题，**不要改地址**（改了会清空绑定和恢复状态）。

---

## 8. 验收清单

- [ ] Actions 手动触发一次成功
- [ ] `ss -lntp | grep 8790` 显示 `127.0.0.1:8790`
- [ ] `systemctl --user status` 是 `active (running)`
- [ ] `loginctl show-user $(id -un) -p Linger` 是 `Linger=yes`
- [ ] `https://dash.comum.top` 要 Basic Auth，登录后能看到卡片
- [ ] 「＋ 添加 Key」能保存（**这是同源白名单是否生效的关键检验点**）
- [ ] 推一行代码，Actions 绿，`journalctl` 里有新的启动记录
- [ ] 发一次坏版本能自动回滚（强烈建议试）

---

## 9. 回滚与日常

流水线里健康检查失败会自动回滚。手工回滚也简单，普通用户即可：

```bash
find ~/opencode-dashboard -mindepth 1 -maxdepth 1 -exec rm -rf {} +
cp -a ~/opencode-dashboard.previous/. ~/opencode-dashboard/
systemctl --user restart opencode-dashboard
```

`~/opencode-dashboard.previous` 只保留**一个**上一版，连发两次坏版本就只能回到“上一次”。

日常命令（都不需要 sudo）：

```bash
systemctl --user status opencode-dashboard
journalctl --user -u opencode-dashboard -f
systemctl --user restart opencode-dashboard
```

---

## 10. 为什么不需要在服务器上放部署脚本

早期做法是把发布脚本装到 `/usr/local/sbin` 再配受限 sudoers。现在改成：

**每次 CI 把 `deploy/deploy.sh` 连同发布包一起送过去，解包后在临时目录里执行。**

好处：

- 服务器上零预置，除了公钥什么都不用放
- 部署逻辑跟着代码版本走，不会出现“服务器上还是旧脚本”的漂移
- 全程普通用户，没有 sudoers 条目，爆炸半径就是该用户自己的文件

---

## 11. 边界与注意事项

| 事项 | 说明 |
|---|---|
| 权限模型 | CI 能以该普通用户身份换掉它运行的程序。服务本身就是这个用户跑的，不涉及系统目录、不涉及 root |
| 保护 main | 建议开 branch protection（Require PR review），并限制谁能改 workflow |
| 改 unit 模板 | `deploy/opencode-dashboard.user.service` 改动会随下次发布生效；端口/白名单走变量或 `deploy.env` |
| 改端口 | 设 Variable `PORT` 或改 `deploy.env`，同时改 nginx 的 `proxy_pass` |
| 数据不在程序目录 | 账户、恢复状态都在 `~/.config/opencode`，发布和回滚都不会碰 |
| linger | 没开的话重启服务器后面板不自启，CI 探活也会失败 |
| 首次手动装 Node | CI 装不了系统包，这一步永远得手动一次 |

---

## 12. 故障速查

| 现象 | 原因 | 处理 |
|---|---|---|
| `Permission denied (publickey)` | 公钥没装 / 用户名错 | 重跑 `setup-ci-access.sh`；核对 `DASHBOARD_SSH_USER` |
| `Host key verification failed` | host key secret 与主机不匹配 | 重新 `ssh-keyscan -t ed25519 <host>`，与 ssh 用的主机名保持一致 |
| `error in libcrypto` / `invalid format` | 私钥带 CR | workflow 已 `tr -d '\r'`；仍报错就重贴 secret |
| `[deploy] 失败: 没有 node` | 还没装 Node 22 | 见第 2 节 |
| `[deploy] 失败: 找不到 /run/user/...` | 没开 linger 或用户从未登录 | `sudo loginctl enable-linger <用户>` |
| `[deploy] 健康检查没通过，已回滚` | 新版本起不来 | `journalctl --user -u opencode-dashboard -n 50` |
| `Failed to connect to bus` | 缺 `XDG_RUNTIME_DIR` | 脚本已自动补；手工执行时自己 export |
| `nginx -t` 报 `cannot load certificate` | 用了带 443 的旧版配置，但证书还没有 | 用仓库里的 HTTP 引导版，跑 certbot 后再启用 443 |
| 打开域名是 500 而不是 401 | `htpasswd` 文件不存在 | `sudo htpasswd -c /etc/nginx/.htpasswd-dashboard <用户>` |
| `certbot` 校验失败 | DNS 没生效 / 80 没通 / ACME 路径被 Basic Auth 挡住 | 配置里已给 `/.well-known/acme-challenge/` 加 `auth_basic off`；确认 `curl -I http://dash.comum.top` 有响应 |
| 域名下写接口 403 | 没配 `DASHBOARD_ALLOWED_ORIGINS` | 配 Variable 后重跑 workflow |
| Actions 不触发 | 只改了文档 / 空提交 | 改 `server.js` 或手动 Run workflow |
