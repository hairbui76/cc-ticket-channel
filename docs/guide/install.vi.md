# Cài đặt và chạy broker

[English](install.md) · Tiếng Việt · [README](../../README.vi.md)

Broker gồm một tiến trình và một database PostgreSQL 16. Phần [Chạy thử](../../README.vi.md#chạy-thử) đã đủ cho cách cài thông thường bằng Docker; trang này nói chi tiết hơn và mô tả các cách chạy khác.

- [Docker](#docker)
- [URL công khai](#url-công-khai)
- [ID và tên của coordinator](#id-và-tên-của-coordinator)
- [Cài trực tiếp](#cài-trực-tiếp)
- [Nâng cấp](#nâng-cấp)
- [Chuyển dữ liệu từ SQLite cũ](#chuyển-dữ-liệu-từ-sqlite-cũ)
- [Đứng sau reverse proxy](#đứng-sau-reverse-proxy)
- [Cloudflare Tunnel](#cloudflare-tunnel)
- [Unix domain socket](#unix-domain-socket)

## Docker

Cài Docker có Compose trước, rồi làm theo phần [Chạy thử](../../README.vi.md#chạy-thử). Các bước đó tạo ra:

| Đường dẫn | Nội dung |
|---|---|
| `.env` | Các thiết lập Compose đọc ở mỗi lệnh: `TICKET_COORDINATOR`, cùng `TICKET_UID` và `TICKET_GID` là user trên máy chủ sở hữu `data/`. Không có file này thì phải export các biến đó trong mọi shell chạy `docker compose`. |
| `data/postgres-password`, `data/database-url` | Mật khẩu và URL của database, chỉ bạn đọc được. |
| `data/keys/<id>.token` | Một file token cho coordinator và một file cho mỗi worker tạo bằng `init` hoặc `add-worker`. Mỗi actor chỉ được nhận đúng file token của mình. |
| volume `pgdata` | Database. |

Chạy `init` một lần. Mỗi cờ `--worker` tạo một worker ID. Nếu bỏ các cờ này, broker tạo B và C.

Docker mở cổng 8765 trên loopback của máy chủ. Muốn dùng cổng khác, đổi số bên trái của `"127.0.0.1:8765:8765"` trong `compose.yaml`, ví dụ `"127.0.0.1:9000:8765"`. PostgreSQL 16 chạy trong service `db`, dữ liệu nằm trong volume `pgdata`. Database không mở ra ngoài, chỉ broker kết nối tới qua `data/database-url`.

**Sao lưu.** Lịch sử được giữ vĩnh viễn, nên hãy sao lưu volume này, ví dụ `docker compose exec db pg_dump -U ticket tickets`.

Thêm worker sau khi cài bằng lệnh dưới đây. Khởi động lại broker để nạp ID mới.

```bash
docker compose run --rm broker add-worker --keys /data/keys --worker qa
docker compose restart broker
```

Chỉ file token mới cần khởi động lại broker. Worker tạo ở tab Identities trên dashboard dùng được ngay ([Identity](identities.vi.md#tab-identities)).

Các lệnh khác của broker cũng chạy như vậy: `docker compose run --rm broker <lệnh> ...`. `docker compose run --rm broker --help` liệt kê tất cả.

## URL công khai

Để dùng remote MCP với OAuth và cookie dashboard `Secure`, đặt URL công khai trước khi chạy: `TICKET_PUBLIC_URL=https://tickets.example.com docker compose up -d`. Broker cũng nhận cờ `--public-url`. Để giữ thiết lập này, ghi `TICKET_PUBLIC_URL=https://tickets.example.com` vào `.env`.

URL công khai cũng bật trang đăng nhập mà claude.ai dùng ([MCP từ xa](coordinators.vi.md#mcp-từ-xa-claudeai-và-client-khác)) và thêm link vào [tin nhắn Telegram](dashboard.vi.md#thông-báo-telegram).

Dashboard nằm ở `/dashboard/`, chỉ admin đăng nhập được, bằng ID và mật khẩu của mình (`add-admin --password` hoặc `set-password`, xem [Mật khẩu](identities.vi.md#mật-khẩu)). Token của coordinator không mở được dashboard.

## ID và tên của coordinator

*Actor* là bất kỳ ai broker biết qua một ID: coordinator, worker hoặc admin. ID actor của coordinator là `A`, trừ khi bạn đặt `TICKET_COORDINATOR=master` (hoặc truyền `--coordinator master` cho `serve`, `init` và `add-worker`); khi đó `init` tạo `data/keys/master.token` và broker yêu cầu có file này. Các ví dụ trong bộ hướng dẫn này dùng `master`; `A` là mặc định cũ. Các launcher trong `deploy/bin/` đã mặc định là `master`.

Mọi file token khác trong thư mục khóa là worker, trừ các file tạo bằng `add-ci` (cho CI runner, [docs/ci.md](../ci.md)) và `add-app` (cho một app được giao ticket tới một danh sách worker cố định). Các coordinator khác và admin là identity trong database ([Identity và đăng nhập](identities.vi.md)).

Dashboard và hướng dẫn `/mcp` gọi coordinator bằng ID của nó, hoặc bằng `TICKET_COORDINATOR_LABEL` (`--coordinator-label`) nếu được đặt; nhãn này không được trùng ID của actor khác. Client hỏi `GET /v1/me` (chỉ cần bearer key, không cần phiên, không ghim) để biết vai trò của mình và ID của coordinator; broker cũ trả 404 thì client coi coordinator là `A`. Muốn đổi tên coordinator đang chạy, xem [Đổi tên coordinator](identities.vi.md#đổi-tên-coordinator).

## Cài trực tiếp

Bạn cần Bun và một database PostgreSQL 16. Chạy từ thư mục gốc của repo:

```bash
bun install --frozen-lockfile
bun run broker init --keys ~/.ticket-channel --coordinator master --worker review --worker docs
# Giờ tạo ~/.ticket-channel/database-url: một dòng chứa URL postgres://, chỉ user chạy broker được đọc.
bun run broker serve --keys ~/.ticket-channel --coordinator master --database-url-file ~/.ticket-channel/database-url
```

`init` tự tạo thư mục khóa và từ chối nếu thư mục đã có sẵn.

`serve` đọc URL database từ `--database-url-file`, hoặc từ `TICKET_DATABASE_URL` nếu không có cờ này. Migration schema chạy khi khởi động. Tạo admin đầu tiên bằng [`add-admin`](identities.vi.md#dòng-lệnh).

Nếu chạy broker như một service, đặt thời gian chờ dừng ít nhất 35 giây ([lý do](development.vi.md#mô-hình-đồng-thời)). Mỗi database chỉ dùng với một broker tại một thời điểm. Đặt PostgreSQL gần broker, tốt nhất trên cùng máy hoặc mạng riêng.

## Nâng cấp

Sao lưu database, lấy bản mới rồi khởi động lại. Migration của schema tự chạy khi broker khởi động.

```bash
docker compose exec db pg_dump -U ticket tickets > "tickets-$(date +%F).sql"
git pull
docker compose build
docker compose up -d
```

Nếu cài trực tiếp: `git pull`, `bun install --frozen-lockfile`, rồi khởi động lại `serve`. Hãy đọc [CHANGELOG.vi.md](../../CHANGELOG.vi.md) trước. Có hai lần nâng cấp cần làm một bước trước khi broker mới khởi động:

- **Lên 0.21.0 trở đi từ bản cũ hơn:** phải chạy `add-admin` trước khi broker mới khởi động ([runbook](../deploy/2026-12-20-multi-coordinator-wave1.md), tiếng Anh).
- **Lên 0.22.0 trở đi:** mọi phiên dashboard kết thúc, nên phải chạy `set-password` cho admin trước khi broker mới khởi động ([runbook](../deploy/2026-12-22-passwords-identities.md), tiếng Anh).

Sau đó cập nhật checkout trên các máy worker và [plugin Claude Code](coordinators.vi.md#plugin-claude-code).

## Chuyển dữ liệu từ SQLite cũ

Để chuyển ticket và OAuth grant từ store SQLite cũ, dừng broker cũ, chép file vào `data/tickets.sqlite3` rồi chạy migration một lần. Chạy lại vẫn an toàn.

```bash
docker compose run --rm broker migrate-sqlite --db /data/tickets.sqlite3 --database-url-file /data/database-url
```

Lệnh này chạy lại an toàn, giữ thứ tự ticket và để trống thời gian của ticket cũ. Khi cài trực tiếp, lệnh là:

```bash
bun run broker migrate-sqlite --db ~/.ticket-channel/tickets.sqlite3 --database-url-file ~/.ticket-channel/database-url
```

Sau đó truyền thư mục khóa và cấu hình OAuth hiện có cho `bun run broker serve`.

## Đứng sau reverse proxy

Broker giới hạn số lần đăng nhập và các request công khai khác theo địa chỉ client. Giới hạn tốc độ theo địa chỉ dùng địa chỉ của peer TCP, nên sau một proxy mọi client dùng chung giới hạn của proxy. Hãy khai báo proxy bằng `serve --trusted-proxy IP` (lặp lại được, mặc định không có; chỉ địa chỉ IP, không nhận dải). Với Compose, thêm cờ này vào `command` của broker trong `compose.yaml`.

- Broker chỉ đọc `X-Forwarded-For` với request đến từ một proxy tin cậy; client là mục ngoài cùng bên phải mà bản thân không phải proxy tin cậy.
- Header sai định dạng thì quay về dùng peer, và client không phải proxy tin cậy không thể đổi địa chỉ của mình bằng header.
- Đứng sau bất kỳ reverse proxy nào trên TCP, `--trusted-proxy` là bắt buộc cho cả giới hạn đăng nhập sai theo client, không chỉ cho giới hạn tốc độ: thiếu nó, mọi client bên ngoài dùng chung địa chỉ của proxy, và mười lần sai mật khẩu từ bất kỳ ai sẽ chặn việc đăng nhập của ID đó với mọi người trong 15 phút.
- Worker đến broker qua SSH tunnel có địa chỉ 127.0.0.1 và không cần cờ này.

Các giới hạn cụ thể nằm ở mục [Đăng nhập sai](identities.vi.md#đăng-nhập-sai).

**Trên Unix socket** (`serve --socket`, [bên dưới](#unix-domain-socket)) không có peer TCP, và chỉ tiến trình cục bộ như `cloudflared` kết nối được, nên broker lấy địa chỉ client từ header `CF-Connecting-IP` của proxy, nếu không có thì từ mục `X-Forwarded-For` ngoài cùng bên phải không phải `--trusted-proxy`. Mục `X-Forwarded-For` sai định dạng bị bỏ qua. Vì broker tin `CF-Connecting-IP` trên socket, proxy đứng trước nó phải tự đặt header này hoặc xoá nó khỏi những gì client gửi (cloudflared tự đặt); nếu không, client tự chọn được địa chỉ của mình. Request không nêu địa chỉ nào, như watcher cục bộ dùng `TICKET_SOCKET`, không có giới hạn mật khẩu theo client và không có giới hạn tốc độ theo địa chỉ, chỉ có giới hạn toàn cục số thao tác đang chạy. Lần sai của nó không bao giờ bị gộp chung, nên không thể khoá một ID với người khác, và broker ghi log điều này một lần cho mỗi trang.

## Cloudflare Tunnel

Tạo một named tunnel với hostname như `tickets.example.com`, trỏ origin tới `http://127.0.0.1:8765`. Chạy `cloudflared` trên máy chủ broker. Watcher dùng HTTPS và WebSocket qua cùng hostname. Giữ xác thực ở broker. Trang đăng nhập Cloudflare Access dành cho trình duyệt không dùng được làm endpoint xác thực cho watcher.

`cloudflared` nối qua TCP cũng là một reverse proxy: hãy khai báo địa chỉ mà broker nhìn thấy bằng [`--trusted-proxy`](#đứng-sau-reverse-proxy) (127.0.0.1 khi broker cài trực tiếp; với Docker là địa chỉ gateway của mạng Compose), hoặc dùng Unix socket ở dưới.

Watcher hay worker sau đó dùng tên miền này:

```bash
TICKET_ACTOR=review TICKET_BROKER=https://tickets.example.com \
  claude --dangerously-load-development-channels server:ticket-channel
```

## Unix domain socket

Nếu muốn dùng **Unix domain socket (UDS)** ở máy chủ, chạy broker trực tiếp với `--socket /duong/dan/rieng/tickets.sock` và đổi origin của tunnel sang Unix socket. Broker và `cloudflared` chạy dưới cùng OS user. Thư mục cha của socket phải tồn tại và nên để riêng cho user đó.

```yaml
ingress:
  - hostname: tickets.example.com
    service: unix:/duong/dan/rieng/tickets.sock
  - service: http_status:404
```

Worker ở xa vẫn kết nối qua URL HTTPS. Watcher trên máy chủ có thể đặt `TICKET_SOCKET=/duong/dan/rieng/tickets.sock` để nối trực tiếp vào socket. Nếu máy chủ dừng cưỡng bức và để lại file socket, xác minh broker đã dừng trước khi xóa file.

[Giao thức origin của Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/concepts/routing/)
