# Ticket Channel

[English](README.md) · Tiếng Việt

Ticket Channel giúp bạn tự vận hành một đội AI viết code trên máy của mình. Bạn, hoặc một AI điều phối thay bạn, giao việc dưới dạng *ticket*. Các *worker* (Claude Code, Codex hoặc Google Antigravity) chạy trên một hay nhiều máy nhận ticket và làm. *Broker* đứng giữa giữ hàng đợi, lịch sử và luật chơi; dashboard trên web cho bạn xem và điều khiển tất cả.

```mermaid
flowchart LR
  P["Bạn<br/>(admin)"] -- dashboard --> B
  C["Coordinator<br/>claude.ai, Claude Code, Codex"] -- giao việc, đọc kết quả --> B
  B["Broker<br/>hàng đợi, lịch sử, luật<br/>PostgreSQL"] -- ticket --> W["Worker<br/>Claude, Codex, Antigravity"]
  W -- kết quả, câu hỏi --> B
```

## Ai làm gì

| Vai | Làm gì | Đăng nhập bằng gì |
|---|---|---|
| **Admin** | Xem mọi ticket, giao và dừng việc, quản lý worker, người dùng và cài đặt | Dashboard, bằng ID và mật khẩu |
| **Coordinator** | Giao ticket và đọc kết quả; chỉ thấy ticket của mình | Connector của claude.ai bằng ID và mật khẩu, hoặc token cho Claude Code và Codex |
| **Worker** | Nhận ticket (từng cái một, hoặc [nhiều cái cùng lúc](docs/guide/workers.vi.md#nhiều-ticket-cùng-lúc)), chạy AI trong thư mục dự án rồi báo kết quả | Token |

*Token* là một chuỗi bí mật dài, lưu trong file. Mỗi người và mỗi chương trình nên có một ID riêng.

## Chạy thử

Bạn cần Docker có Compose, `git` và `openssl`. Riêng worker ở bước 5 cần thêm Linux có `bubblewrap`, [Bun](https://bun.sh), Claude Code và một tài khoản Claude. Ở đây mọi thứ chạy trên cùng một máy.

**1. Tải code và tạo cấu hình.** Coordinator chính tên là `master`; mấy dòng cuối tạo mật khẩu cho database.

```bash
git clone https://github.com/hairbui76/cc-ticket-channel.git
cd cc-ticket-channel
printf 'TICKET_COORDINATOR=master\nTICKET_UID=%s\nTICKET_GID=%s\n' "$(id -u)" "$(id -g)" > .env
mkdir -p data && chmod 700 data
(umask 077
 openssl rand -hex 24 > data/postgres-password
 printf 'postgres://ticket:%s@db:5432/tickets\n' "$(cat data/postgres-password)" > data/database-url)
```

**2. Chạy broker.** `init` tạo file token cho `master` và cho một worker tên `w1` trong `data/keys/`. Chỉ chạy lệnh này một lần.

```bash
docker compose build
docker compose run --rm broker init --keys /data/keys --worker w1
docker compose up -d
```

**3. Tạo admin.** Gõ mật khẩu hai lần (từ 8 ký tự). Bỏ qua token mà lệnh in ra: admin đăng nhập bằng mật khẩu.

```bash
docker compose run --rm broker add-admin owner --password --keys /data/keys --database-url-file /data/database-url
```

**4. Đăng nhập** tại <http://localhost:8765/dashboard/> với ID `owner` và mật khẩu vừa đặt.

**5. Chạy worker** ở một terminal khác, trong cùng thư mục. `claude setup-token` đăng nhập tài khoản Claude và in ra một token; dán token đó vào lệnh kế tiếp (màn hình không hiện gì). Thay `~/my-project` bằng một thư mục dự án có sẵn; AI có thể sửa file trong đó mà không hỏi.

```bash
bun install --frozen-lockfile
claude setup-token
read -rs CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN
TICKET_ACTOR=w1 TICKET_TOKEN_FILE=data/keys/w1.token bun run claude-worker --cwd ~/my-project
```

Chờ đến khi thấy `Connected as w1`. Nếu worker thoát với mã 5 thì sandbox chưa chạy được: xem [cách sửa thường gặp](docs/guide/workers.vi.md#sandbox). Muốn dùng [Codex](docs/guide/workers.vi.md#worker-codex) hoặc [Antigravity](docs/guide/workers.vi.md#worker-antigravity-hoặc-gemini) thì chỉ cần thay bước này.

**6. Giao một ticket.** Trên dashboard bấm **New ticket**, nhập ID như `hello-1`, chọn `w1`, viết "Liệt kê các file trong thư mục này và cho biết dự án làm gì." rồi bấm **Assign**.

**7. Đọc kết quả.** Mở ticket trong tab **Tickets**. Ticket đi từ `queued` sang `running` rồi `done`, và kết quả nằm ngay trên trang. Nếu là `failed`, trang cũng ghi rõ lý do.

Dừng worker bằng Ctrl+C, dừng broker bằng `docker compose down`. Dữ liệu vẫn còn trong `data/` và trong một Docker volume.

## Việc hằng ngày

- **Thêm worker.** Dashboard → **Identities → New identity**, role worker; chép token sang máy chạy worker rồi khởi động adapter ở đó. [Chi tiết](docs/guide/workers.vi.md#thêm-một-worker)
- **Thêm người.** Cũng nút đó, role coordinator, kèm mật khẩu. Gửi ID và mật khẩu cho người đó. [Chi tiết](docs/guide/identities.vi.md#tab-identities)
- **Kết nối claude.ai.** Cho broker một địa chỉ HTTPS công khai, thêm `https://<host>/mcp` làm custom connector rồi đăng nhập bằng một coordinator. [Địa chỉ](docs/guide/install.vi.md#url-công-khai) · [Connector](docs/guide/coordinators.vi.md#mcp-từ-xa-claudeai-và-client-khác)
- **Điều phối từ Claude Code.** Cài plugin và mở phiên bằng token của coordinator. [Chi tiết](docs/guide/coordinators.vi.md#plugin-claude-code)
- **Đặt hoặc đặt lại mật khẩu.** Identities → **Set password**; nếu không admin nào vào được thì chạy trên máy broker: `docker compose run --rm broker set-password owner --keys /data/keys --database-url-file /data/database-url`. [Chi tiết](docs/guide/identities.vi.md#mật-khẩu)
- **Thu hồi quyền.** Identities → **Revoke** làm token và mật khẩu hết hiệu lực ngay; **Delete…** sau đó giải phóng một ID chưa từng dùng. [Chi tiết](docs/guide/identities.vi.md#đổi-token-thu-hồi-và-xoá)
- **Gặp lỗi "pinned".** Mỗi ID chỉ thuộc về một phiên đang chạy. Bấm **Reset session** ở tab Workers hoặc Identities rồi khởi động lại client. [Chi tiết](docs/guide/identities.vi.md#phiên-và-ghim)
- **Cập nhật.** Sao lưu database, rồi `git pull`, `docker compose build`, `docker compose up -d`. [Đọc trước khi làm](docs/guide/install.vi.md#nâng-cấp)

## Tài liệu

| Hướng dẫn | Nội dung |
|---|---|
| [Cài đặt và chạy](docs/guide/install.vi.md) | Docker, cài trực tiếp, nâng cấp, reverse proxy, Cloudflare Tunnel, Unix socket |
| [Worker](docs/guide/workers.vi.md) | Worker Claude, Codex, Antigravity/Gemini, sandbox, model, quota, systemd |
| [Coordinator](docs/guide/coordinators.vi.md) | claude.ai, plugin Claude Code, giao việc, khóa file, việc nối tiếp, câu hỏi, Code Mode |
| [Identity và đăng nhập](docs/guide/identities.vi.md) | Vai, mật khẩu, token, dòng lệnh, đổi tên, OAuth |
| [Dashboard](docs/guide/dashboard.vi.md) | Các tab, mức dùng gói, token và chi phí, thông báo Telegram |
| [Phát triển](docs/guide/development.vi.md) | Mô hình đồng thời, kiểm tra, test, benchmark |

Tham khảo (tiếng Anh): [câu hỏi từ worker](docs/ask-master.md) · [khóa file](docs/leases.md) · [CI runner](docs/ci.md) · [chạy worker bằng systemd](deploy/systemd/README.md)

Thay đổi của từng phiên bản nằm trong [changelog](CHANGELOG.vi.md). [CODEMAP](CODEMAP.md) cho biết file nào làm gì. Để kiểm tra code: `bun run typecheck`, rồi `bun run check:changed` ([cách chạy test](docs/guide/development.vi.md#chạy-test)).
