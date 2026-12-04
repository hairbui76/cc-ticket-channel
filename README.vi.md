# Ticket Channel cho Claude Code

Tiếng Việt · [English](README.md)

Broker TypeScript chạy trên Bun và lưu ticket cùng toàn bộ lịch sử trong PostgreSQL 16. Phiên A giao việc cho một hoặc nhiều worker có ID riêng. Claude Code nhận việc qua MCP Channels. Worker Codex nhận cùng loại ticket qua Codex App Server. Cả hai loại worker kết nối WebSocket tới broker. Khi có kết quả hoặc lỗi, broker báo cho A. Mỗi worker dùng phiên đăng nhập của mình để xử lý ticket.

## Chạy broker bằng Docker

Cài Docker và Compose, sau đó chạy các lệnh sau.

```bash
git clone https://github.com/hairbui76/cc-ticket-channel.git
cd cc-ticket-channel
mkdir -p data
chmod 700 data
export TICKET_UID="$(id -u)" TICKET_GID="$(id -g)"
(umask 077
 openssl rand -hex 24 > data/postgres-password
 printf 'postgres://ticket:%s@db:5432/tickets\n' "$(cat data/postgres-password)" > data/database-url)
docker compose build
docker compose run --rm broker init --keys /data/keys --worker review --worker docs --worker tests
docker compose up -d
```

Chạy `init` một lần. Mỗi cờ `--worker` tạo một worker ID. Nếu bỏ các cờ này, broker tạo B và C. Gửi cho mỗi agent riêng file token của họ từ `data/keys/`. Broker dùng cổng 8765 trên loopback. PostgreSQL 16 chạy trong service `db`, dữ liệu nằm trong volume `pgdata`. Database không mở ra ngoài, chỉ broker kết nối tới qua `data/database-url`. Lịch sử được giữ vĩnh viễn, nên hãy sao lưu volume này, ví dụ `docker compose exec db pg_dump -U ticket tickets`.

Để dùng remote MCP với OAuth và cookie dashboard `Secure`, đặt URL công khai trước khi chạy: `TICKET_PUBLIC_URL=https://tickets.example.com docker compose up -d`. Broker cũng nhận cờ `--public-url`. Dashboard nằm ở `/dashboard/`, chỉ token của coordinator đăng nhập được.

ID actor của coordinator là `A`, trừ khi bạn đặt `TICKET_COORDINATOR=master` (hoặc truyền `--coordinator master` cho `serve`, `init` và `add-worker`); khi đó `init` tạo `data/keys/master.token` và broker yêu cầu có file này. Mọi actor khác là worker. Dashboard và hướng dẫn `/mcp` gọi coordinator bằng ID của nó, hoặc bằng `TICKET_COORDINATOR_LABEL` (`--coordinator-label`) nếu được đặt; nhãn này không được trùng ID của actor khác. Client hỏi `GET /v1/me` (chỉ cần bearer key, không cần phiên, không ghim) để biết vai trò của mình và ID của coordinator; broker cũ trả 404 thì client coi coordinator là `A`. Muốn đổi tên coordinator đang chạy, xem [Đổi tên coordinator](#đổi-tên-coordinator).

Để chuyển ticket và OAuth grant từ store SQLite cũ, dừng broker cũ, chép file vào `data/tickets.sqlite3` rồi chạy migration một lần. Chạy lại vẫn an toàn.

```bash
docker compose run --rm broker migrate-sqlite --db /data/tickets.sqlite3 --database-url-file /data/database-url
```

Thêm worker sau khi cài bằng lệnh dưới đây. Khởi động lại broker để nạp ID mới.

```bash
docker compose run --rm broker add-worker --keys /data/keys --worker qa
docker compose restart broker
```

## Cài plugin Claude Code

Cài [uv](https://docs.astral.sh/uv/getting-started/installation/) trên máy chạy watcher. Trong Claude Code, chạy hai lệnh sau.

```text
/plugin marketplace add hairbui76/cc-ticket-channel
/plugin install ticket-channel@cc-ticket-channel
```

Khởi động riêng một phiên `A` và một phiên cho mỗi worker ID. Đặt `TICKET_BROKER` thành URL HTTPS nếu broker chạy trên máy khác. Mặc định watcher nối tới `http://127.0.0.1:8765`.

```bash
TICKET_CODE_MODE=1 TICKET_ACTOR=review TICKET_TOKEN_FILE="$HOME/.ticket-channel/review.token" \
  claude --dangerously-load-development-channels plugin:ticket-channel@cc-ticket-channel
```

Nếu tổ chức đã thêm plugin vào allowlist, dùng `--channels plugin:ticket-channel@cc-ticket-channel`. Coordinator dùng `list_workers` để xem ID và trạng thái kết nối, rồi giao mỗi ticket cho một ID. Worker offline sẽ nhận ticket khi kết nối lại.

Watcher báo cho broker biết nó chạy bằng tài khoản nào để dashboard hiển thị trên thẻ worker. Nó gửi `TICKET_ACCOUNT` nếu biến này được đặt, nếu không thì gửi dòng đầu của `~/.ticket-channel/<actor>.account` (ví dụ `review.account`), nếu không thì gửi dòng đầu của file dùng chung cũ `~/.ticket-channel/account`, nếu không thì gửi email trong `~/.claude.json`, nếu không nữa thì gửi "API key" khi có `ANTHROPIC_API_KEY`. Dùng file này khi phiên đăng nhập bằng token dài hạn: watcher được kết nối lại bằng `/mcp` sẽ đọc lại file, nhưng không thấy giá trị env mới. Đặt `TICKET_ACCOUNT_FILE` để dùng một file khác thay cho cả hai. File không hợp lệ bị bỏ qua kèm một cảnh báo. Nhãn này nằm trong header `X-Ticket-Account` của mỗi kết nối WebSocket. Nó không bao giờ là token hay key, và bị bỏ qua nếu không phải 1 đến 200 ký tự ASCII in được.

## Chạy worker Codex

Bạn có thể chạy coordinator bằng Claude Code và dùng Codex cho một hoặc nhiều worker. Trên máy chạy worker, cài Codex CLI và Bun, đăng nhập bằng `codex login`, rồi clone repo này. Với ID `B` đã đăng ký, chạy từ thư mục repo broker.

```bash
bun install --frozen-lockfile
TICKET_ACTOR=B TICKET_TOKEN_FILE="$HOME/.ticket-channel/B.token" \
  bun run codex-worker \
  --cwd /duong/dan/tuyet/doi/toi/project-worker
```

Giữ tiến trình chạy nền và nhắn coordinator `A` giao việc cho B như bình thường. Khi khởi động, adapter mở một tiến trình Codex App Server và một thread, rồi giữ cả hai suốt vòng đời của nó. Sau khi turn của ticket đầu tiên bắt đầu, adapter lưu ID thread vào `~/.ticket-channel/B.thread` (dùng `--thread-file ĐƯỜNG_DẪN` để đổi chỗ) và tiếp tục thread đó ở lần khởi động sau. Nếu không tiếp tục được thread, adapter thoát thay vì mở phiên mới; xóa file đó nếu muốn bắt đầu lại. Mỗi ticket là một turn mới trên thread đó, và adapter gửi câu trả lời cuối hoặc lỗi về A. Mỗi worker xử lý một ticket tại một thời điểm. Nên dùng worktree riêng nếu hai worker sửa cùng repo. Mặc định Codex chạy ở chế độ workspace: chỉ ghi được thư mục làm việc (`--cwd`), lệnh không có mạng và không bao giờ hỏi phê duyệt. Thêm `--writable-root ĐƯỜNG_DẪN` (lặp lại được) cho thư mục khác cần ghi, ví dụ `.git` dùng chung của worktree, và `--network on` để có mạng (server test loopback, PostgreSQL). Với `--sandbox full` (hoặc `TICKET_CODEX_SANDBOX=full`) Codex chạy với `danger-full-access`: không sandbox, toàn quyền đĩa và mạng, vẫn không hỏi phê duyệt. Chỉ dùng trên máy dành riêng cho worker. `--writable-root` và `--network` bị từ chối khi dùng `--sandbox full`. Worker ghi log sandbox thực tế khi khởi động, ví dụ `Codex sandbox: full (danger-full-access, network on)`, và thread được tiếp tục sẽ chuyển sang sandbox đó. Timeout mặc định của mỗi ticket là 30 phút; hết thời gian thì turn bị ngắt. Dùng `--timeout SO_GIAY` để thay đổi. Mọi lỗi từ App Server đều được báo là ticket thất bại. Mỗi yêu cầu tới App Server hết hạn sau 60 giây (`--rpc-timeout SO_GIAY`). Nếu tiến trình App Server dừng, adapter báo ticket đang chạy là thất bại, không nhận thêm ticket nào và thoát với mã lỗi khác 0. Adapter không tự khởi động lại App Server. Nếu operator reset phiên được ghim của worker, adapter ngắt turn đang chạy và thoát với mã 3 mà không gọi broker thêm lần nào; broker tự đánh dấu các ticket đang chạy của worker đó là thất bại. Nếu broker từ chối phiên vì actor đã được ghim vào phiên khác, adapter thoát với mã 4. Trong cả hai trường hợp adapter không kết nối lại; hãy khởi động lại để ghim phiên mới. Watcher Claude Code gặp tình huống tương tự sẽ ngừng kết nối lại và các tool của nó báo rằng cần khởi động lại phiên.

Tin nhắn của operator gửi lúc ticket đang chạy được thêm vào turn đang chạy (`turn/steer`). Tin nhắn đến trong lúc adapter đang nhận ticket hoặc đang nén thread sẽ được giữ lại và chuyển vào turn ngay khi turn bắt đầu. Tin nhắn về một ticket khác không được chuyển vào turn. Khi không có ticket nào chạy, adapter trả lời rằng không có gì để điều hướng. Yêu cầu dừng sẽ ngắt turn, hoặc bỏ qua turn nếu nó chưa bắt đầu, rồi báo ticket thất bại với "Stopped by operator".

Worker ở xa đặt `TICKET_BROKER=https://tickets.example.com`. Có thể dùng `TICKET_OAUTH_CONFIG` thay cho `TICKET_TOKEN_FILE`, hoặc đặt `TICKET_SOCKET` khi nối qua socket cục bộ. `TICKET_CODEX_SANDBOX` (hoặc `--sandbox full|workspace`, cùng `--writable-root ĐƯỜNG_DẪN` và `--network on|off`) chọn sandbox của Codex; xem bên dưới. Adapter báo tài khoản cho dashboard theo cách tương tự: `TICKET_ACCOUNT` nếu được đặt, nếu không thì `~/.ticket-channel/B.account` (file riêng của actor, hoặc `TICKET_ACCOUNT_FILE`), nếu không nữa thì "API key" khi đăng nhập bằng API key, hoặc email của lần đăng nhập trong `$CODEX_HOME/auth.json` (mặc định `~/.codex/auth.json`). Adapter không bao giờ đọc file dùng chung `~/.ticket-channel/account`, vì file đó chứa tài khoản Claude khi cả hai chạy trên cùng một máy. Email được đọc từ ID token chỉ để hiển thị; adapter không bao giờ gửi hay ghi log token. Ticket chưa claim được giao lại khi kết nối. Với ticket đã claim trước khi tiến trình dừng, kiểm tra thread trong log và workspace trước khi giao lại.

## Chạy worker agent ACP (Gemini CLI hoặc Antigravity)

Worker agent ACP chạy ticket bằng một agent nói Agent Client Protocol qua stdio. Cùng một worker chạy được **Gemini CLI** hoặc **Antigravity CLI** của Google (`agy`), chọn bằng cấu hình. Chủ sở hữu chưa chọn giữa hai lựa chọn. Với broker, worker luôn là worker Gemini: client `gemini-worker`, loại phiên `gemini`, nguồn mức dùng `gemini`.

**Chọn agent.**
- **Lựa chọn 1, Antigravity: `agy acp` (`--profile agy`).** Google giới thiệu `agy` là bản kế nhiệm của Gemini CLI. Lệnh `agy acp` cung cấp ACP qua stdio, có tiếp tục phiên. Đăng nhập một lần trên VM worker bằng `agy acp --login` (đăng nhập không cần trình duyệt). *Chưa được kiểm chứng ở đây: repo này chưa từng chạy `agy`.* Điều đó gồm cách đăng nhập, nội dung lỗi, việc nó có báo model hay hỗ trợ `session/set_model` không, và nơi nó lưu tài khoản đã đăng nhập; vì vậy dashboard không hiện tài khoản trừ khi bạn đặt `TICKET_ACCOUNT` hoặc `~/.ticket-channel/<actor>.account`.
- **Lựa chọn 2, Gemini CLI với API key (`--profile gemini`, mặc định).** Từ 2026-06-18, Gemini CLI chỉ chạy với Gemini API key trả phí, Vertex AI, hoặc Code Assist Standard/Enterprise. Đăng nhập bằng tài khoản Google cá nhân không còn dùng được. Đặt `GEMINI_API_KEY` (hoặc thiết lập Vertex) trong môi trường của worker. Worker chuyển môi trường cho agent, trừ các thiết lập `TICKET_*` của chính nó.

| Profile | Lệnh | Danh tính trên dashboard | Đổi model |
|---|---|---|---|
| `gemini` | `gemini --acp --approval-mode yolo --skip-trust` | email đang dùng trong `~/.gemini/google_accounts.json` (`$GEMINI_CLI_HOME`) | `session/set_model` (ngay lập tức), nếu không thì tiến trình mới với `-m MODEL` |
| `agy` | `agy acp` | không biết (đặt `TICKET_ACCOUNT` hoặc file tài khoản) | `session/set_model` nếu có, nếu không thì không đổi được |

`--profile gemini|agy` (hoặc `TICKET_AGENT_PROFILE`, mặc định `gemini`) chọn profile. `--agent-cmd "CHƯƠNG_TRÌNH THAM_SỐ"` (hoặc `TICKET_AGENT_CMD`) thay lệnh của profile. Lệnh được tách như argv: không qua shell, hỗ trợ ngoặc `'…'` và `"…"`. Lệnh rỗng là lỗi. Mọi thứ khác là ACP chuẩn và được dò từ agent:
- chỉ dùng `session/load` khi `initialize` báo `loadSession`, nếu không thì mở phiên mới mỗi lần (có ghi log);
- đọc model từ `session/new` hoặc `session/load`, và chỉ dùng `session/set_model` nếu nó chạy được; agent không có model thì báo `models: []`;
- thông báo, loại update và yêu cầu không biết được ghi log một lần rồi bỏ qua.

**Các bước cho người vận hành (worker1-gemini trên worker1):**

1. Cài agent và đăng nhập (lựa chọn 1 hoặc 2 ở trên).
2. Trên broker: `bun ts/broker.ts add-worker --keys PATH --worker worker1-gemini --coordinator master`, rồi khởi động lại broker để nạp khóa mới.
3. Chép `worker1-gemini.token` vào `~/.ticket-channel/worker1-gemini.token` trên VM worker (quyền 0600).
4. Chạy launcher `~/.local/bin/ticket-gemini [THƯ_MỤC_DỰ_ÁN]` (mặc định `~/work`) trong tmux và để nó chạy. Launcher chuyển tiếp `TICKET_AGENT_PROFILE` và `TICKET_AGENT_CMD`; nội dung xem phần tiếng Anh. Ví dụ: `TICKET_AGENT_PROFILE=agy ticket-gemini`, hoặc `GEMINI_API_KEY=… ticket-gemini`.

**Worker chạy gì.** Một tiến trình agent và một phiên ACP trong suốt vòng đời của worker.
- **Tự động cho phép.** Mỗi `session/request_permission` được trả lời bằng lựa chọn cho phép của yêu cầu đó, chọn theo loại (`allow_always` trước, nếu không thì `allow_once`), nên agent không có chế độ YOLO vẫn chạy không cần người. Profile Gemini còn chạy CLI ở chế độ YOLO với `--skip-trust`, chỉ tin cậy thư mục dự án trong lần chạy đó; thiếu nó, Gemini CLI không giao diện sẽ từ chối thư mục chưa tin cậy. Chỉ dùng worker trên máy hoặc thư mục dành riêng cho nó.
- **Khởi động lại.** Khi tiến trình thoát, nó được khởi động lại với backoff (1 giây, gấp đôi dần tới `--restart-max`, mặc định 60 giây). Phiên được tiếp tục bằng `session/load` nếu agent hỗ trợ; ID phiên lưu trong `~/.ticket-channel/<actor>.session`. Ticket đang chạy lúc tiến trình sập được báo là thất bại.
- **Ticket.** Mỗi ticket là một prompt trong phiên đó, và kết quả là tin nhắn cuối của agent. Câu trả lời bắt đầu bằng `BLOCKED:`, một lời từ chối hoặc một lỗi đều làm ticket thất bại. Mỗi ticket có hạn 30 phút (`--timeout`). Hết hạn hoặc lệnh dừng sẽ gửi `session/cancel`. Prompt không kết thúc trong `--cancel-grace` thì tiến trình bị kill rồi khởi động lại.
- **Chat của người vận hành.** ACP không thể thêm dữ liệu vào prompt đang chạy. Tin nhắn đến trong lúc chạy ticket được xếp hàng: worker trả lời "Queued for ticket X…", và khi prompt hiện tại xong thì gửi tin đó thành prompt kế tiếp trong cùng phiên. Khi không có ticket nào chạy, worker trả lời rằng không có gì để gửi tới.
- **Kết thúc phiên.** Phiên bị reset (thoát mã 3) và phiên bị ghim chỗ khác (thoát mã 4) được xử lý như worker Codex.
- **Danh tính.** Tài khoản trên dashboard lấy từ `TICKET_ACCOUNT`, nếu không thì từ danh tính của profile (xem bảng), nếu không nữa thì từ `~/.ticket-channel/<actor>.account`. Không file token hay thông tin đăng nhập nào được đọc hoặc ghi log.
- **Mức dùng.** Worker báo nguồn `gemini`: tổng token của các prompt trong phiên, không có cửa sổ gói. Nó đặt `blocked` khi một prompt lỗi:
  - `quota` khi gặp RESOURCE_EXHAUSTED hoặc một quota được nêu tên;
  - `billing` khi có vấn đề thanh toán;
  - `rate_limit` với mọi lỗi 429 khác.

  Đây là lỗi của Google API; với `agy`, việc phân loại này chỉ là giả định, chưa được kiểm chứng.
- **Khi nào hết bị chặn.**
  - Chặn `quota` hết sau thời gian thử lại mà lỗi gợi ý (RetryInfo `retryDelay`, hoặc "retry in 23s"), nếu không thì sau `TICKET_GEMINI_QUOTA_TTL_MINUTES` (mặc định 60).
  - `rate_limit` hết sau thời gian gợi ý, nếu không thì sau 10 phút.
  - `billing` giữ nguyên tới khi một prompt thành công hoặc worker khởi động lại.
  - Việc hết chặn được báo ngay.

## Mức dùng gói trên dashboard

Cả hai client báo mức dùng gói của tài khoản qua `POST /v1/usage`, với cùng các header phiên như khi gọi tool. Không có gì được gửi sau khi phiên bị reset hoặc bị từ chối vì đã ghim vào phiên khác.

- **Claude Code.** Đặt `statusline.py` trong repo này làm lệnh status line (chỉ cần Python 3) trong `~/.claude/settings.json`:

  ```json
  { "statusLine": { "type": "command", "command": "python3 /duong/dan/tuyet/doi/toi/cc-ticket-channel/statusline.py" } }
  ```

  Nó in một dòng ngắn như `5h 42% · 7d 18%` (hoặc `$3.42 session` khi dùng API key). Nó cũng ghi giới hạn 5 giờ và 7 ngày, chi phí và số token vào `~/.ticket-channel/usage.json` (quyền 0600; đặt `TICKET_USAGE_FILE` để đổi chỗ). Watcher kiểm tra file đó 5 giây sau khi kết nối, rồi cứ mỗi 60 giây, và gửi đi khi file thay đổi.
- **Giới hạn tuần của Claude Fable.** Status line không có cửa sổ cho giới hạn này, nên watcher có thể dò nó. Đặt setup token của Claude Code vào `~/.ticket-channel/claude-oauth.token` (một dòng, quyền 0600); Claude Code không truyền `CLAUDE_CODE_OAUTH_TOKEN` cho watcher. Tối đa mỗi 15 phút, watcher gửi một request một token tới model Fable (khoảng 34 token đầu vào) và đọc các header `anthropic-ratelimit-unified-7d_oi-*`. Kết quả thành cửa sổ `seven_day_fable` ("Fable · 7 days" trên dashboard), được thêm sau các cửa sổ của status line trong mọi báo cáo mức dùng cho tới khi cũ hơn 6 giờ. Giới hạn theo model khác mà header nêu tên sẽ hiện thành `unified_<claim>`, tổng cộng tối đa 4 cửa sổ. Không có file token thì không dò và không ghi log. Sau lỗi 401, 403, 429 hoặc lỗi mạng, watcher chờ gấp đôi, tối đa 6 giờ. Token chỉ dùng trong header `Authorization` của request đó và không bao giờ được ghi log.

  | Biến | Mặc định | Ý nghĩa |
  |---|---|---|
  | `TICKET_CLAUDE_OAUTH_TOKEN_FILE` | `~/.ticket-channel/claude-oauth.token` | File setup token |
  | `TICKET_FABLE_PROBE_SECONDS` | `900` | Số giây giữa hai lần dò; `0` tắt việc dò |
  | `TICKET_FABLE_PROBE_MODEL` | `claude-fable-5-2` | Model dùng để dò |
- **Codex.** Adapter đọc giới hạn của tài khoản từ chính phiên App Server của nó (`account/rateLimits/read` và `account/rateLimits/updated`). Với tài khoản API key, nó đọc số token và chi phí của thread worker (`account/usage/read`). Nó hỏi lại mỗi 5 phút (`--usage-poll SO_GIAY`) và gửi khi dữ liệu thay đổi, hoặc cứ mỗi 15 phút dù không đổi (`--usage-heartbeat SO_GIAY`).

Lỗi khi báo mức dùng chỉ được ghi log một lần cho mỗi loại và không ảnh hưởng đến ticket.

**Trạng thái và Refresh trên dashboard.** Hàng tab hiển thị trạng thái kết nối trực tiếp và thời điểm cập nhật gần nhất; trên điện thoại phần này nằm dưới các tab. Nút **Refresh** ở Overview > Accounts yêu cầu các worker gửi số liệu mới ngay. Menu của nút đặt chu kỳ làm mới tự động (Off, 10s, 30s, 1m, 5m, 10m hoặc 30m; mặc định tắt, lưu trong trình duyệt, tạm dừng khi tab bị ẩn).

- Nút này gọi `POST /api/usage/refresh`. Broker gửi `{"kind": "usage_refresh", "request_id": "…"}` tới mọi worker đang kết nối mà client đã gửi `X-Ticket-Capabilities: usage-refresh` khi kết nối (`channel.py` và Codex worker ở phiên bản này có gửi). Broker không bao giờ gửi sự kiện này cho coordinator hay cho client cũ, vì client cũ sẽ hiểu nhầm một sự kiện lạ thành một task.
- Broker chờ tối đa 5 giây để mỗi worker được hỏi lưu một báo cáo, rồi trả về `{requested, reported, pending}`. `pending` là các worker chưa trả lời kịp. Báo cáo có `observed_at` bằng với báo cáo đã lưu vẫn được tính, nên status line không đổi vẫn tính là đã trả lời.
- Mỗi 10 giây chỉ làm mới được một lần cho tất cả mọi người (nếu không sẽ nhận 429 kèm `retry_after`), và việc làm mới không thêm gì vào History.
- **Cách các client trả lời.** Watcher của Claude gửi lại file status line ngay. Nó cũng chạy lần dò Fable, nhưng chỉ khi lần dò gần nhất đã cách hơn 5 phút, với thời hạn 3 giây, nên việc làm mới không bao giờ thêm quá một lần dò mỗi 5 phút. Codex worker gọi `account/rateLimits/read` với thời hạn 4 giây. Nếu lệnh đó lỗi thì nó không gửi gì, và worker hiện là pending. Mỗi client bắt đầu tối đa một lần làm mới mỗi 5 giây.

## Worker sẵn sàng hay không

Broker không bao giờ giao việc mới cho worker không làm được. Một worker **không sẵn sàng** khi nó offline (không kết nối và không có phiên được ghim), khi client báo nó bị chặn, hoặc khi một cửa sổ quota không phải Fable đạt 100% và chưa tới giờ reset. Cửa sổ đã qua giờ reset được coi là đã reset. Cửa sổ Fable đạt 100%, dữ liệu mức dùng cũ hơn 6 giờ và chưa có báo cáo mức dùng chỉ là cảnh báo.

- **Bị chặn.** Báo cáo mức dùng có thể kèm `"blocked": {"reason": "credits" | "billing" | "quota" | "rate_limit", "message", "since"}`, gửi trong mọi báo cáo cho tới khi hết chặn. Worker Codex đặt nó khi một turn thất bại vì hết credit, lỗi thanh toán, quota hoặc rate limit; credit và thanh toán chỉ hết chặn khi một turn hoàn thành, còn quota và rate limit cũng hết chặn khi mọi cửa sổ trở lại dưới 100%. Watcher Claude đặt `quota` khi lần dò Fable bị từ chối 429 chung, và gỡ khi lần dò thành công hoặc status line còn dư; từ chối riêng cho model Fable chỉ thành cửa sổ Fable ở 100%, không phải chặn.
- **`list_workers`** cho biết mỗi worker `available`, `reason` (ví dụ `out of credits since 2026-12-04T04:17Z` hoặc `quota five_hour 100% until 2026-12-04T06:31Z`), `kind`, `until`, `since`, `warnings` và tóm tắt mức dùng. Hãy xem `available` và `reason` trước khi giao việc.
- **`assign_task`** từ chối ticket mới cho worker không sẵn sàng với `409 worker unavailable: <reason>`. `force: true` vẫn giao và ghi sự kiện `assign_forced` kèm người đã ép; chỉ dùng khi operator yêu cầu rõ ràng. Giao lại ticket đã có và ticket đang chạy không bị ảnh hưởng. Giao cho worker chưa từng kết nối cũng bị từ chối, trừ khi ép.
- **Dashboard.** Thẻ worker và thẻ Accounts hiện nhãn ("Unavailable: out of credits", "Quota reached until 14:20") và các cảnh báo. Trong form New ticket, worker không sẵn sàng bị làm mờ kèm lý do; chọn nó sẽ hiện **Send anyway**, gửi `force: true` (`POST /api/tickets`). Các lần ép giao hiện là `assign_forced` trong History.

## Model và effort của từng worker

Mỗi thẻ worker ở tab Workers của dashboard có ô chọn **Model** và **Effort**. Các ô liệt kê những gì worker đó đã báo, và **Default** nghĩa là dùng thiết lập riêng của client. Chỉ người vận hành đổi được, từ dashboard: `PUT /api/workers/<id>/model-config {"model", "effort"}` với phiên dashboard.
- Coordinator thấy `model_config` của từng worker trong `list_workers` nhưng không có tool nào để đổi.
- Lựa chọn được kiểm tra theo báo cáo gần nhất của worker. Chưa có báo cáo thì trả về 409 "worker has not reported its models". Model hoặc effort không có trong báo cáo thì trả về 400.
- Mỗi thay đổi được ghi audit là `model_config_set`.
- Broker lưu lựa chọn qua các lần khởi động lại. Nó đẩy lựa chọn tới worker khi lựa chọn thay đổi và mỗi khi worker kết nối lại. Worker áp dụng rồi báo lại.

Cách từng client áp dụng:

| Client | Có hiệu lực | Cách làm |
|---|---|---|
| Worker Codex | turn kế tiếp | model và effort đi vào `turn/start` kế tiếp (danh sách model lấy từ `model/list` của App Server) |
| Worker agent ACP (Gemini CLI hoặc agy) | ngay lập tức | `session/set_model` trên phiên đang chạy, và đặt lại sau mỗi lần khởi động lại. Agent không có nó thì được chạy tiến trình mới với tham số model (Gemini: `-m`), báo là có hiệu lực khi khởi động lại. Chưa biết tham số model nào của `agy`, nên nếu không có `session/set_model` thì không đổi được model. Agent ACP không có thiết lập effort. |
| Watcher Claude Code | phiên kế tiếp | `channel.py` ghi `model` và `modelSettings["<ID model chuẩn>"].effortLevel` vào `~/.claude/settings.json` (hoặc `$CLAUDE_CONFIG_DIR/settings.json`, hoặc `TICKET_CLAUDE_SETTINGS` nếu được đặt). Việc ghi là nguyên tử, giữ các khóa khác, lưu bản sao `.bak-` có dấu thời gian (giữ 5 bản mới nhất), và không ghi đè file mà Claude Code vừa đổi. Thay đổi có hiệu lực khi phiên Claude Code khởi động lại. Default (null) để nguyên file. |

Trạng thái:
- `in_sync`: worker đang chạy đúng cấu hình đã chọn, hoặc chưa chọn gì.
- `pending`: lựa chọn chưa được áp dụng.
- `restart`: lựa chọn đã lưu nhưng có hiệu lực ở phiên sau (Claude).
- `unsupported`: client không áp dụng cấu hình được đẩy tới (client cũ).
- `offline`: worker chưa kết nối.

Chủ sở hữu giữ coordinator master ở Opus với effort high: hãy đặt như vậy trên thẻ của master.

## Thông báo Telegram

Broker có thể gửi tin nhắn Telegram khi có việc cần bạn chú ý. Cài đặt gồm ba bước:

1. Trên Telegram, nhắn [@BotFather](https://t.me/BotFather), gửi `/newbot` và sao chép bot token nó đưa.
2. Trên dashboard, mở **Settings > Notifications** và dán token. Broker kiểm tra token với Telegram (`getMe`) rồi mới lưu.
3. Bấm **Connect Telegram** rồi bấm **Start** trong cuộc trò chuyện vừa mở. Muốn gửi vào một nhóm thì dùng link nhóm và chọn nhóm. Bot trả lời "Connected to ticket broker". Mỗi link dùng được một lần, hết hạn sau 10 phút, và link mới thay cho link cũ.

Trên cùng trang đó bạn có thể kết nối nhiều chat, gỡ một chat và gửi tin thử. Nhật ký gửi liệt kê các lần gửi gần đây, số lần thử và lỗi.

| Sự kiện | Gửi khi | Tin nhắn | Mặc định |
|---|---|---|---|
| `ticket_failed` | một ticket kết thúc với trạng thái failed | ❌ Ticket t1 failed on B: dòng đầu của kết quả | bật |
| `operator_message` | coordinator trả lời bạn (tool `reply` của nó) | 💬 A: dòng đầu của câu trả lời | bật |
| `worker_availability` | một worker không sẵn sàng nữa (hết credit, lỗi thanh toán, bị giới hạn tốc độ, quota 100%), và lần nữa khi nó sẵn sàng lại | ⛔ B unavailable: out of credits · ⏳ B quota reached until 14:20 UTC · ✅ B available again | bật |
| `assign_forced` | một ticket bị ép giao cho worker không sẵn sàng | ⚠️ Forced assignment: t2 to C by A (offline) | bật |
| `long_running` | một ticket đã chạy N phút kể từ khi được nhận (một lần cho mỗi lần nhận) | 🐢 Ticket t3 running for 61 min on B | bật, 60 phút |
| `unacked_result` | một kết quả đã chờ xác nhận N phút (một lần cho mỗi kết quả) | 📭 Result of t4 (done) not acked for 31 min | bật, 30 phút |
| `worker_offline` | một worker còn ticket queued hoặc running đã mất kết nối N phút, kể cả khi phiên của nó vẫn được ghim; khi nó kết nối lại sau đó thì có thông báo đã online lại | 📴 B offline for 6 min with 1 queued, 0 running · 🔌 B back online | bật, 5 phút |

- Lần đầu broker thấy một worker là mốc ban đầu của worker đó, nên khởi động lại không thông báo lại những trạng thái đã có từ trước.
- Mỗi thông báo gắn với một điều kiện (ví dụ lần thất bại của ticket này, hoặc đợt offline này của worker). Cùng một điều kiện chỉ được gửi tối đa một lần mỗi `cooldown_minutes` (30). Khi khởi động, broker đọc lại các lần gửi thành công từ nhật ký gửi, nên khởi động lại không gửi lặp.
- Mỗi phút gửi tối đa `max_per_minute` (20) thông báo. Thông báo vượt giới hạn bị bỏ, và một phút sau có một tin tóm tắt 📦 cho biết số lượng.
- Nếu Telegram không nhận thông báo cho chat nào (Telegram bị lỗi), thông báo được thử lại mỗi 5 phút cho tới khi hết thời gian cooldown. Khi chưa có bot hoặc chưa có chat thì không ghi nhận gì, nên ticket chạy lâu hay worker offline vẫn được thông báo khi có chat kết nối.
- Tin nhắn là văn bản thuần. Khi có `--public-url`, mỗi tin kết thúc bằng một link: `<public-url>/dashboard/#tickets/<id>`, `#chat/<coordinator>` hoặc `#workers`. Không có `--public-url` thì không có link.
- Dòng đầu được cắt ngắn. Giá trị biến môi trường, thông tin Bearer, API key, JWT, bot token và các chuỗi dài giống token khác được thay bằng `[redacted]`.

Broker chỉ đọc update của Telegram khi đang có link kết nối còn hạn (long polling, không dùng webhook), nên lúc khác nó không tranh với chương trình khác dùng cùng bot. Việc gửi được thử lại (lỗi mạng, 5xx, 429 theo `retry_after`) tối đa 4 lần và không bao giờ làm chậm thao tác ticket. Chat nào chặn hoặc gỡ bot sẽ hiện ở mục lỗi gần nhất của trang.

**Dùng file cấu hình.** `serve --telegram-config FILE` (hoặc `TICKET_TELEGRAM_CONFIG`) đọc token, danh sách chat và (tùy chọn) cài đặt từ một file JSON. Dashboard hiển thị nhưng không sửa được những gì file đặt; vẫn kết nối thêm chat được, và sửa được cài đặt khi file không có mục `settings`. File chỉ được để chủ sở hữu đọc (`chmod 600`), nếu không broker từ chối khởi động. Nếu Telegram từ chối token, broker ghi log và vẫn tiếp tục chạy.

```json
{ "bot_token": "123456789:AAH...", "chat_ids": [123456789, -1001234567890], "settings": { "cooldown_minutes": 15 } }
```

**Quyền riêng tư.** Bot token chỉ nằm trên server: dashboard chỉ hiện 4 ký tự cuối, và token không bao giờ xuất hiện trong log, event hay nhật ký gửi. Nội dung thông báo (ID ticket, tên worker, vài chữ đầu của lỗi hoặc tin nhắn) được gửi tới máy chủ Telegram.

## Endpoint MCP từ xa

Broker cũng có thể tự làm MCP server tại `https://<host>/mcp` (Streamable HTTP, trả JSON). Client kết nối bằng URL và không cần cài gì trên máy. Chạy `serve` với `--public-url https://<host>` để bật máy chủ OAuth tích hợp. Không có cờ này, `/mcp` chỉ nhận bearer token tĩnh.

- **Claude Desktop hoặc claude.ai.** Vào Settings, chọn Connectors, rồi Add custom connector, và nhập `https://<host>/mcp`. Trang đăng nhập sẽ mở ra. Dán token của actor mà connector sẽ đóng vai, ví dụ nội dung `A.token`, rồi bấm Approve.
- **Claude Code dùng OAuth.** Chạy `claude mcp add --transport http tickets https://<host>/mcp` rồi xác thực qua `/mcp`.
- **Claude Code hoặc client khác dùng bearer token.** Chạy `claude mcp add --transport http tickets https://<host>/mcp --header "Authorization: Bearer $(cat ~/.ticket-channel/A.token)"`.

Bộ tool đi theo vai của actor: giống các tool trực tiếp của watcher, thêm `execute`. Client từ xa không nhận sự kiện đẩy, nên hãy gọi `list_tasks` để xem việc mới hoặc kết quả. Kết nối MCP không chiếm chỗ watcher Channels của actor.

Access token do máy chủ tích hợp cấp có hạn một giờ và chỉ dùng được trên `/mcp`. Refresh token được xoay vòng, hạn 30 ngày. Mỗi lần cấp gắn với token tĩnh đã dán lúc đăng nhập, nên thay file `.token` của actor rồi khởi động lại broker sẽ thu hồi các lần cấp của actor đó. Dùng `--mcp-allow-origin https://example.com` để cho phép client chạy trên trình duyệt từ origin khác.

## Code Mode

Khởi động Claude Code với `TICKET_CODE_MODE=1`. Dùng `search_tools` để xem các thao tác được phép và `execute` để chạy JavaScript đồng bộ qua `ticket.call(tên, tham_số)`. Một lần chạy có thể gọi tối đa 32 thao tác trong cùng một transaction PostgreSQL. Nếu có lỗi, toàn bộ batch được hoàn tác. Thông báo được gửi sau commit. Sandbox QuickJS chỉ có API thao tác ticket. [Ví dụ coordinator giao nhiều việc bằng một lần gọi](README.md#code-mode)

## Cài trực tiếp, nâng cấp và so sánh với Rust

```bash
bun install --frozen-lockfile
bun run broker init --keys ~/.ticket-channel --worker review --worker docs
# Một dòng chứa URL postgres://, chỉ user chạy broker được đọc.
bun run broker serve --keys ~/.ticket-channel --database-url-file ~/.ticket-channel/database-url
```

`serve` đọc URL database từ `--database-url-file`, hoặc từ `TICKET_DATABASE_URL` nếu không có cờ này. Migration schema chạy khi khởi động. Khi nâng cấp từ SQLite, dừng broker cũ rồi sao chép dữ liệu một lần bằng `bun run broker migrate-sqlite --db ~/.ticket-channel/tickets.sqlite3 --database-url-file ~/.ticket-channel/database-url`. Lệnh này chạy lại an toàn, giữ thứ tự ticket và để trống thời gian của ticket cũ. Sau đó truyền thư mục khóa và cấu hình OAuth hiện có cho broker TypeScript.

Mỗi actor chỉ giữ một phiên. Watcher gửi `X-Ticket-Session` với id tạo một lần cho mỗi tiến trình, và broker ghim actor vào phiên đầu tiên. Tiến trình watcher khởi động lại sẽ bị từ chối (409) cho tới khi chủ hệ thống bấm **Reset session** trên dashboard tại `/dashboard/` (chỉ token của coordinator đăng nhập được). Test cần `TEST_DATABASE_URL` trỏ tới role PostgreSQL có quyền tạo database. Nếu chuyển về broker Rust, khởi động watcher ở chế độ tool trực tiếp. Mỗi database chỉ dùng với một broker tại một thời điểm. [Lệnh chạy lại benchmark và đăng ký watcher cho từng project](README.md#native-install-upgrade-and-compare-with-rust)

## Đổi tên coordinator

`rename-actor` đổi một ID actor ở mọi bảng và trường sự kiện có lưu ID đó, trong một transaction, ví dụ đổi coordinator `A` thành `master`. Văn bản tự do như nội dung ticket và tin nhắn giữ nguyên. Hãy dừng broker trước: mỗi broker đang chạy giữ một advisory lock của PostgreSQL, và `rename-actor` từ chối khi lock đó đang bị giữ, khi còn client khác kết nối (trừ khi có `--ignore-other-connections`), khi không khóa được 8 bảng trong 5 giây, khi schema không phải phiên bản nó biết (migration 5), và khi ID mới đã có dữ liệu. Mã thoát là 0 khi đã đổi (hoặc không có gì để đổi, hoặc đã đổi từ trước), 1 khi từ chối hoặc lỗi, 2 khi dùng sai tham số. URL lấy từ `--database-url-file`, rồi `--database-url`, rồi `TICKET_DATABASE_URL`, rồi `DATABASE_URL`, và không bao giờ được in ra.

```bash
pg_dump --format=custom --file "tickets-$(date +%F).dump" "$(cat ~/.ticket-channel/database-url)"
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url --dry-run
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url
mv ~/.ticket-channel/A.token ~/.ticket-channel/master.token   # khóa của broker, giữ nguyên nội dung
bun run broker serve --keys ~/.ticket-channel --coordinator master --database-url-file ~/.ticket-channel/database-url
```

Sau đó đổi những thứ nằm ngoài database: mục `actors` trong cấu hình OAuth nếu có; trên máy coordinator là `~/.ticket-channel/A.token` và `A.account` (thành `master.*`); và `TICKET_ACTOR` cùng đường dẫn file token của watcher. Khởi động lại watcher, rồi bấm **Reset session** cho `master` nếu phiên được ghim là phiên watcher. Grant OAuth vẫn hoạt động vì nó gắn với khóa không đổi và các dòng của nó đã được đổi tên. Phiên đăng nhập dashboard cũng vẫn giữ vì cùng lý do.

## OAuth 2.0 và Bearer token

Xác thực áp dụng cho kết nối HTTP/WebSocket từ watcher đến broker. Claude Code vẫn kết nối watcher bằng MCP stdio. Cả token tĩnh và access token OAuth đều được gửi trong header `Authorization: Bearer`.

- **Bearer tĩnh** dùng khóa riêng từng ID do lệnh `init` của broker sinh. Dùng `--keys` ở broker và `TICKET_TOKEN_FILE` ở watcher nếu bạn cần thay đường dẫn mặc định.
- **OAuth 2.0** dùng grant **Client Credentials**. Nhà cung cấp cần hỗ trợ HTTP Basic cho client và introspection theo RFC 7662 qua HTTPS. Tạo một OAuth client cho mỗi vai trò, rồi cấu hình audience và scope của broker. Broker kiểm tra `active`, `client_id`, `iss`, `aud`, `scope` và `exp`. Watcher tự lấy access token, làm mới và kết nối lại khi hết hạn.
- Khởi động broker với `--oauth-config /duong/dan/broker-oauth.json`. Có thể truyền đồng thời `--keys` để chấp nhận cả hai phương thức. Đặt `TICKET_OAUTH_CONFIG=/duong/dan/B.oauth.json` khi chạy watcher B. Cất JSON chứa secret ngoài repo và đặt quyền `600`.

Broker lưu kết quả introspection hợp lệ trong 5 giây, tối đa đến lúc token hết hạn. Đặt `cache_seconds: 0` để kiểm tra mỗi request. Broker xác thực lại khi WebSocket kết nối lại và đóng kết nối khi token hết hạn.

[Mẫu JSON đầy đủ cho broker và watcher](README.md#oauth-20-and-bearer-tokens)

## Tên miền Cloudflare Tunnel và Unix domain socket

Tạo một named tunnel với hostname như `tickets.example.com`, trỏ origin tới `http://127.0.0.1:8765`. Chạy `cloudflared` trên máy chủ broker. Các worker đặt `TICKET_BROKER=https://tickets.example.com` khi khởi động Claude Code. Watcher dùng HTTPS và WebSocket qua cùng hostname. Giữ xác thực ở broker. Trang đăng nhập Cloudflare Access dành cho trình duyệt không dùng được làm endpoint xác thực cho watcher.

Nếu muốn dùng **Unix domain socket (UDS)** ở máy chủ, chạy broker trực tiếp với `--socket /duong/dan/rieng/tickets.sock` và đổi origin của tunnel sang Unix socket. Broker và `cloudflared` chạy dưới cùng OS user. Thư mục cha của socket phải tồn tại và nên để riêng cho user đó.

```yaml
ingress:
  - hostname: tickets.example.com
    service: unix:/duong/dan/rieng/tickets.sock
  - service: http_status:404
```

Worker ở xa vẫn kết nối qua URL HTTPS. Watcher trên máy chủ có thể đặt `TICKET_SOCKET=/duong/dan/rieng/tickets.sock` để nối trực tiếp vào socket. Nếu máy chủ dừng cưỡng bức và để lại file socket, xác minh broker đã dừng trước khi xóa file. Đặt PostgreSQL gần broker, tốt nhất trên cùng máy hoặc mạng riêng.

## Hợp đồng xử lý

| Công cụ | Phiên | Hành vi |
|---|---|---|
| assign_task | A | Giao id, worker, body. Gửi lại với cùng ID và nội dung trả về ticket hiện có. |
| list_workers | A | Xem danh sách ID worker và trạng thái kết nối. |
| get_task, list_tasks | A và worker | A thấy mọi ticket. Mỗi worker chỉ thấy phần của mình. Danh sách hỗ trợ limit và offset. |
| claim_task | Worker | Chuyển queued thành running. Chỉ lần đầu trả claimed_now=true và nội dung ticket, tiết kiệm một lượt get_task. |
| finish_task | Worker | Ghi trạng thái done hoặc failed và kết quả. Gửi lại cùng kết quả được chấp nhận. |
| ack_result | A | Đánh dấu A đã nhận kết quả, dừng nhắc khi kết nối lại. |

Sự kiện chỉ mang ID ticket và trạng thái. Worker nhận nội dung khi claim thành công. Ticket đã giao khi worker offline sẽ được đẩy khi worker trở lại. Sau khi kết nối lại, ticket đang chạy có thể sinh sự kiện recover. Worker kiểm tra tiến độ hoặc file đã tạo trước khi tiếp tục. Nếu chưa rõ thao tác có hoàn tất, cần xác minh trước khi chạy lại. Broker lưu kết quả cuối cùng và đẩy lại cho A khi A kết nối, cho tới khi A gọi ack_result. Không có cam kết chạy đúng một lần cho các tác dụng phụ bên ngoài broker.

Mỗi triển khai dùng một coordinator A, một tiến trình broker và một database PostgreSQL với số worker do bạn cấu hình. Hệ thống không lưu đăng nhập Claude, không đo quota, không chuyển tài khoản khi hết hạn mức. Nếu nhiều worker sửa cùng repo, giao phạm vi file riêng hoặc cho mỗi worker một Git worktree.

## Tài liệu giao thức

- [Claude Code Channels](https://code.claude.com/docs/en/channels)
- [Channel contract và định dạng notification](https://code.claude.com/docs/en/channels-reference)
