# Worker

[English](workers.md) · Tiếng Việt · [README](../../README.vi.md)

Worker là chương trình nhận ticket từ broker, chạy một AI viết code trong thư mục dự án rồi báo kết quả. Mỗi loại AI có một chương trình riêng, gọi là *adapter*:

| Adapter | AI | Cách chạy |
|---|---|---|
| `claude-worker` | Claude Code, headless (`claude -p`) | [Worker Claude](#worker-claude) |
| `codex-worker` | Codex CLI, qua Codex App Server | [Worker Codex](#worker-codex) |
| `gemini-worker` | Antigravity (`agy`) hoặc Gemini CLI, qua Agent Client Protocol (ACP) | [Worker Antigravity hoặc Gemini](#worker-antigravity-hoặc-gemini) |

Một phiên Claude Code đang mở cũng làm worker được, nhờ [plugin](coordinators.vi.md#plugin-claude-code).

- [Thêm một worker](#thêm-một-worker)
- [Worker xử lý ticket thế nào](#worker-xử-lý-ticket-thế-nào)
- [Worker Claude](#worker-claude)
- [Worker Codex](#worker-codex)
- [Worker Antigravity hoặc Gemini](#worker-antigravity-hoặc-gemini)
- [Cô lập tiến trình của phiên](#cô-lập-tiến-trình-của-phiên)
- [Ngữ cảnh mới cho mỗi ticket](#ngữ-cảnh-mới-cho-mỗi-ticket)
- [Kích thước context](#kích-thước-context)
- [Model và effort](#model-và-effort)
- [Subagent](#subagent)
- [Worker sẵn sàng hay không](#worker-sẵn-sàng-hay-không)
- [Nhãn tài khoản](#nhãn-tài-khoản)
- [Dừng, khởi động lại và mã thoát](#dừng-khởi-động-lại-và-mã-thoát)
- [Chạy như một service](#chạy-như-một-service)

## Thêm một worker

1. **Tạo ID và token.** Trên dashboard: **Identities → New identity**, role worker; token chỉ hiện một lần. Hoặc trên máy broker: `add-worker` ([lệnh](install.vi.md#docker)), lệnh này ghi `<keys>/<id>.token` và cần khởi động lại broker.
2. **Chép token** vào một file riêng tư trên máy worker, mặc định là `~/.ticket-channel/<id>.token` (quyền 0600).
3. **Clone repo này** trên máy đó, cài Bun và chạy `bun install --frozen-lockfile`.
4. **Cài và đăng nhập AI** (Claude Code, Codex hoặc `agy`), rồi chạy adapter của nó như bên dưới.

Các thiết lập adapter nào cũng nhận:

| Biến | Cờ | Ý nghĩa |
|---|---|---|
| `TICKET_ACTOR` | `--actor` | ID của worker |
| `TICKET_BROKER` | `--broker` | URL của broker, mặc định `http://127.0.0.1:8765`. HTTP thường chỉ dùng được với localhost; máy khác cần HTTPS (hoặc SSH tunnel). |
| `TICKET_TOKEN_FILE` | `--token-file` | File token |
| `TICKET_SOCKET` | `--socket` | Unix socket cục bộ thay cho URL |
| | `--cwd` | Thư mục dự án mà AI làm việc |
| | `--timeout` | Số giây cho mỗi ticket |

Mỗi ID chỉ chạy một adapter. Mỗi worker xử lý một ticket tại một thời điểm, trừ khi worker Claude hoặc Codex được đặt để chạy [nhiều ticket](#nhiều-ticket-cùng-lúc). Nên dùng worktree riêng nếu hai worker sửa cùng repo.

## Worker xử lý ticket thế nào

Ticket mới ở trạng thái `queued`. Broker chỉ đẩy ID và trạng thái của ticket; worker gọi `claim_task` để chuyển nó sang `running` và nhận nội dung (chỉ lần đầu trả `claimed_now=true`). Khi xong, worker gọi `finish_task` với `done` hoặc `failed` kèm kết quả; gửi lại cùng một kết quả vẫn được chấp nhận.

- **Kết nối lại.** Ticket đang chờ được đẩy lại khi worker kết nối lại; ticket đang chạy dở quay lại dưới dạng sự kiện `recover`. Nếu adapter dừng sau khi đã nhận một ticket, lần kết nối sau nó báo rằng ticket đó đã được nhận. Hãy kiểm tra thread trong log và workspace trước khi giao lại. Không có cam kết chạy đúng một lần cho các tác dụng phụ bên ngoài broker. Vì vậy hãy xem việc gì đã làm rồi trước khi chạy lại một ticket.
- **Chat.** Chat, lời nhắn thêm và lệnh dừng trong lúc chạy ticket đi tới đúng thread hoặc phiên của ticket đó. Worker nhận chat từ mọi coordinator, và lời nhắn thêm vào một turn đang chạy ghi rõ người gửi.
- **Câu hỏi.** AI nào cũng có tool `ask_master` để hỏi coordinator sở hữu ticket ([docs/ask-master.md](../ask-master.md#the-worker-adapters), tiếng Anh).
- **Worker được đọc gì.** Chỉ dẫn của worker ghi: Cấm đọc `~/.codex`, ngoại trừ quyền chỉ đọc nội dung skill và plugin đã cài đặt (`~/.codex/skills/**` và `~/.codex/plugins/cache/**/skills/**`). Vẫn cấm đọc `auth.json`, session, lịch sử, `config.toml`, SQLite, log, mọi đường dẫn khác trong `~/.codex`, cũng như `~/.claude` và `~/.ticket-channel`. Ngoại lệ: auto-memory của chính worker Claude (`projects/*/memory/**` dưới `CLAUDE_CONFIG_DIR`) được đọc và ghi; ticket và chỉ dẫn của coordinator luôn thắng memory, memory không bao giờ chứa bí mật, còn file token, credentials và phần còn lại của thư mục đó vẫn bị cấm. Skill không được mở rộng phạm vi ticket. Nếu skill yêu cầu thảo luận ý tưởng hoặc đặt câu hỏi, chỉ dẫn trong ticket được ưu tiên. Ticket headless không chờ câu trả lời và chỉ dùng `ask_master` khi được phép.
- **Đăng nhập và quota.** Broker không lưu đăng nhập AI nào và không chuyển tài khoản khi hết quota: mỗi worker dùng lần đăng nhập trên máy của nó.
- **Máy dùng chung.** Worker đang làm ticket của coordinator này có thể đọc file của coordinator khác (chấp nhận: không có sandbox theo identity).

## Nhiều ticket cùng lúc

Chỉ dành cho worker Claude và Codex. Với mặc định là 1, worker xử lý ticket lần lượt từng cái.

| Biến | Cờ | Mặc định | Ý nghĩa |
|---|---|---|---|
| `TICKET_PARALLEL` | `--parallel` | `1` | Số ticket worker chạy cùng lúc, `1..4` |
| `TICKET_PARALLEL_MIN_FREE_MB` | | `3000` | Bộ nhớ trống (`MemAvailable`, MB) cần có để bắt đầu ticket thứ hai trở đi |

- **Làn.** Mỗi ticket đang chạy có tiến trình, phiên và kết nối `ask_master` riêng: ticket Claude có `claude -p` riêng trong sandbox riêng; ticket Codex thứ hai trở đi có App Server riêng, mở khi cần và đóng khi xong. Dừng, hết giờ hay crash chỉ kết thúc đúng ticket đó. Các phiên dùng chung thư mục làm việc; phần hướng dẫn yêu cầu mỗi phiên dùng git worktree riêng.
- **Ticket nào chạy tiếp.** Ticket cũ nhất trong hàng đợi mà được phép chạy. Ticket vẫn nằm chờ khi `paths` của nó trùng với ticket đang chạy hoặc ticket cũ hơn đang chờ của worker này, hoặc khi ticket mà nó tiếp nối chưa xong. Ticket không có `paths` thì không chờ nhau, vì vậy hãy ghi `paths` cho các ticket sửa cùng file.
- **Điều kiện an toàn.** Ticket đầu tiên luôn được chạy. Ticket tiếp theo phải chờ khi thiếu bộ nhớ trống, khi tải 1 phút từ 1,5 x số CPU trở lên, hoặc khi một cửa sổ quota của tài khoản (không tính Fable) từ 85% trở lên. Hai lần bắt đầu cách nhau khoảng 10 giây. Ticket đang chờ được xét lại khi có ticket kết thúc, khi có ticket mới và mỗi 30 giây.
- **Chat.** Tin nhắn có ID ticket sẽ đến ticket đó. Không có ID thì đến ticket duy nhất đang chạy; nếu nhiều ticket đang chạy, không phiên nào nhận tin và worker trả lời bằng danh sách ID.
- **App Server đầu tiên của Codex** sống cùng worker. Khi nó chết, ticket của nó thất bại, các ticket khác chạy nốt, rồi worker thoát với mã 1.

## Khi phiên chết ngay lúc khởi động

Khi 3 ticket liên tiếp thất bại vì tiến trình AI kết thúc trong 15 giây mà không có output nào, worker Claude hoặc Codex ngừng nhận ticket và báo bị chặn (dạng giới hạn tốc độ, kèm lý do và dòng lỗi cuối). Sau đó nó thử một ticket mỗi 5 phút, các ticket khác vẫn nằm trong hàng đợi. Nếu sau 5 phút hàng đợi trống, worker lại hiện là sẵn sàng và ticket bạn giao tiếp theo chính là lần thử. Output đầu tiên của một phiên sẽ gỡ trạng thái chặn. Lượt Codex thất bại khi App Server vẫn chạy (ví dụ đăng nhập hết hạn) không được tính. Nội dung báo lỗi của ticket có kèm dòng cuối mà tiến trình ghi ra stderr.

Worker Codex lưu số đếm này trong `<thread-file>.starts`, vì App Server đầu tiên chết thì worker cũng thoát. Muốn thử lại ngay, hãy xóa file đó rồi khởi động lại worker; với Claude chỉ cần khởi động lại.

## Worker Claude

`ts/claude-worker.ts` chạy ticket trong phiên Claude Code headless (`claude -p`). Worker này cần Linux có [bubblewrap](https://github.com/containers/bubblewrap) (`/usr/bin/bwrap`) cho [sandbox](#sandbox), và thông tin đăng nhập Claude Code trong môi trường: `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token` in ra một token) hoặc `ANTHROPIC_API_KEY`.

```sh
bun run claude-worker --actor review --cwd ~/work [--timeout 1800] [--chat-idle 1800] [--stop-grace 5] \
  [--broker URL | --socket PATH] [--token-file PATH] [--claude COMMAND] [--state-dir DIR] [--claude-home DIR] [--no-sandbox] [--claude-arg ARG ...]
```

Worker chuyển token cho các phiên của nó và không bao giờ đọc, in hay sửa token; nó cũng không đăng nhập hay đăng xuất gì. Worker chạy lâu dài nên dùng launcher `ticket-claude-worker` qua một [service](#chạy-như-một-service). Nếu một máy chạy nhiều worker Claude, cho mỗi worker một `--claude-home` riêng (`TICKET_CLAUDE_HOME` với launcher); nếu không chúng dùng chung một thư mục cấu hình Claude.

**Phiên**

- **Phiên ticket mới:** một tiến trình `claude -p --input-format stream-json --output-format stream-json --verbose --session-id <uuid mới> --dangerously-skip-permissions --agents <subagent> --strict-mcp-config`, kèm `--model` và `--effort` khi admin đã chọn, và `--mcp-config <relay ask_master>` ngay trước `--strict-mcp-config` khi ask bridge của ticket đã sẵn sàng. Nội dung ticket là tin nhắn đầu. Worker nối kết quả các turn theo thứ tự nhận, ngăn cách bằng `---`. Khi có nhiều kết quả, worker giữ phần văn bản mới nhất trong giới hạn 12.000 điểm mã Unicode. Trường `is_error` của turn cuối quyết định trạng thái thành công hay thất bại khi phiên hoàn tất.
- **Chat trong lúc chạy ticket** được ghi vào stdin của phiên đó thành một turn nữa. Phiên thoát khi có kết quả mà không còn gì trong hàng đợi. Chat lúc rảnh mở một phiên chỉ để chat, giữ đến khi rảnh `--chat-idle` giây (mặc định 1800) hoặc một ticket bắt đầu.
- **Công cụ lập lịch** bị chặn trong mọi phiên headless, kể cả phiên chat lúc rảnh. Worker thêm danh sách chặn `ScheduleWakeup`, `CronCreate`, `CronDelete` và `CronList` sau các đối số Claude bổ sung. Nếu truyền dấu kết thúc tùy chọn qua `--claude-arg=--`, worker báo lỗi cấu hình và thoát mã 1 trước khi liên hệ broker.
- **Dừng và hết hạn** (`--timeout`, mặc định 1800 giây) hủy phiên: SIGINT, SIGTERM sau một nửa `--stop-grace`, rồi SIGKILL cả nhóm tiến trình. Chat của người vận hành và coordinator không hủy phiên. Worker báo lý do gián đoạn trước, sau đó nối các kết quả turn đã nhận và giữ phần văn bản mới nhất còn vừa trong giới hạn 12.000 điểm mã. Quy tắc này cũng áp dụng khi worker tắt. Worker Claude gửi một cảnh báo trước hạn 5 phút, hoặc khi đã dùng 70% thời gian nếu timeout dưới 10 phút. Khi hết hạn, worker kèm báo cáo có nội dung gần nhất nếu có và giữ phần cuối nếu báo cáo vượt giới hạn kết quả. Kết quả thành công cuối cùng đến trước turn cảnh báo hoặc lệnh hủy vẫn được giữ.
- **Không để lại tiến trình mồ côi:** mỗi phiên là trưởng một nhóm tiến trình riêng, và cả nhóm bị SIGKILL khi ticket hoặc cuộc chat kết thúc.
- **Dừng sạch:** khi nhận SIGTERM hoặc SIGINT, worker ngừng nhận ticket, hủy phiên đang chạy, báo ticket thất bại "worker stopped", gọi `POST /v1/session/release` (cố gắng hết sức, tối đa 5 giây) rồi thoát mã 0. Sau đó broker đóng socket của worker; lần đóng này không bị coi là reset.

**Tách khỏi Claude Code của bạn**

- Mỗi phiên chạy với `CLAUDE_CONFIG_DIR` là một thư mục riêng của worker (mặc định `<state-dir>/claude-worker-home`, quyền 0700, không bao giờ là `~/.claude`).
  - Worker tự viết `settings.json`, chỉ có `attribution` rỗng (nên commit không có dòng ghi công) và `autoCompactWindow` (xem [Kích thước context](#kích-thước-context)).
  - Không khóa nào được chép từ cấu hình của bạn: không `enabledPlugins` (cũng không có plugin nào được cài ở đó), không `hooks`, không `statusLine`, không `permissions` (phiên bỏ qua bước hỏi quyền) và không `env` (môi trường của worker được chuyển nguyên vẹn).
  - Không file thông tin đăng nhập nào được chép hay tạo: Claude Code lấy `CLAUDE_CODE_OAUTH_TOKEN` từ môi trường trước mọi lần đăng nhập đã lưu.
  - `--strict-mcp-config` chặn mọi MCP server trừ những server truyền bằng `--mcp-config`, và worker chỉ truyền đúng một: relay `ask_master` riêng của ticket (stdio server `ticket`, `bun ts/ask-relay.ts`). Phiên chat, hoặc phiên ticket không dựng được ask bridge, không có `--mcp-config` nên không có MCP server nào. Server của người dùng và server của plugin, kể cả watcher ticket-channel, không bao giờ chạy trong phiên.
  - Không biến `TICKET_*` nào của worker tới được phiên; môi trường của relay chỉ thêm `TICKET_ASK_SOCKET` và `TICKET_ASK_NONCE` (socket của bridge và nonce của phiên), không bao giờ có token của broker.

### Sandbox

Mọi phiên chạy trong bubblewrap (`/usr/bin/bwrap`, `ts/claude-sandbox.ts`): vẫn thấy hệ thống file của máy và project, nhưng thông tin đăng nhập của các agent khác và token của worker (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.ticket-channel`, `~/.config/ticket-channel`, `~/.claude.json*`, mọi khóa trong `~/.ssh` trừ khóa push GitHub, ...) bị ẩn; các file khởi động shell, hook và config git chạy bên ngoài sandbox chỉ đọc được; phiên có PID namespace riêng, `/tmp` trống và biến môi trường theo danh sách cho phép. Khi khởi động, worker kiểm tra bố cục bằng file canary (preflight) và thoát mã 5 nếu sandbox không hoạt động; unit không thử lại mã 5. `TICKET_CLAUDE_SANDBOX=off` trong file env của actor (hoặc `--no-sandbox`) là công tắc khẩn cấp: khi đó phiên thấy toàn bộ thư mục home, và worker cảnh báo trong log và trong chat trên dashboard. Trên Ubuntu 24.04, bwrap cần profile AppArmor `/etc/apparmor.d/bwrap`. Nếu home có `~/.profile` hoặc `~/.bash_login` mà chưa có `~/.bash_profile`, worker tự tạo `~/.bash_profile` để nạp lại file đó, nên login shell vẫn chạy như trước.

Nếu worker thoát với mã 5 khi khởi động, log ghi rõ thiếu gì. Cách sửa thường gặp trên Ubuntu:

- `sudo apt-get install bubblewrap`
- thêm profile AppArmor cho bwrap ([cách làm](../../deploy/systemd/README.md#claude-session-sandbox-goal-11-b), mục "Prerequisite", tiếng Anh)
- dùng thư mục dự án không nằm dưới `/tmp`, vì `/tmp` trong sandbox là trống

Chi tiết, danh sách đầy đủ những gì bị ẩn hoặc chỉ đọc, và các rủi ro còn lại: [deploy/systemd/README.md](../../deploy/systemd/README.md#claude-session-sandbox-goal-11-b) (tiếng Anh).

### Mức dùng, quota và token

- **Cửa sổ mức dùng** lấy từ hai nguồn. Worker tự hỏi API lúc kết nối, 10 phút một lần, khi bấm **Refresh** và sau một lỗi quota, nên worker đang rảnh vẫn có số đúng: một yêu cầu với một token đầu ra tới model Fable, header trả về nêu cửa sổ 5 giờ, 7 ngày và cửa sổ tuần của Fable. Tài khoản hết credits Fable thì hỏi qua Haiku, và Fable hiện 100%. `TICKET_FABLE_PROBE_SECONDS` đặt khoảng cách giữa các lần hỏi (`0` là tắt); cần có `CLAUDE_CODE_OAUTH_TOKEN` và không hỏi khi dùng API key. Khi một phiên đang chạy, `rate_limit_event` trong stream cập nhật các cửa sổ mà nó nêu. Chúng được gửi với nguồn `claude-statusline`.
- **Bị chặn:** lỗi assistant `error: "rate_limit"` chặn worker vì rate limit, hoặc vì quota khi một cửa sổ đang bị từ chối. Một `rate_limit_event` bị từ chối chặn worker vì quota tới khi cửa sổ reset. `billing_error` và `account_on_hold` chặn vì thanh toán tới khi một turn chạy được. Chặn vì quota cũng kết thúc khi API trả lời rằng tài khoản vẫn còn hạn mức (chỉ một model hết). Quota không có giờ reset thì hết chặn sau `TICKET_CLAUDE_QUOTA_TTL_MINUTES` (mặc định 60).
- **Token:** mỗi lần gọi API của phiên chính là một sự kiện `<session>:<message id>` (`CallTokens`). Claude Code in một dòng assistant cho mỗi khối nội dung với `stop_reason: null`; các dòng cùng message id được gộp theo từng trường (lấy số lớn nhất) và gửi một lần: ở dòng có `stop_reason`, khi tin nhắn kế tiếp bắt đầu, hoặc khi phiên thoát (sau khi đọc hết stdout, trước phần còn lại). Khi phiên kết thúc, phần còn lại của `result.modelUsage` (subagent và lệnh gọi phụ) được gửi theo từng model là `<session>:rest:<model>`, không bao giờ đếm hai lần.
  - Ánh xạ: `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` (phần 1 giờ lấy từ `cache_creation.ephemeral_1h_input_tokens`) và `output_tokens`; không có số liệu reasoning.
  - Với API key, `total_cost_usd` tích lũy của phiên cũng được gửi dưới dạng phần chi phí tăng thêm (`cost_source: "client"`).
- **Token của subagent:** stream chỉ có tin nhắn của phiên chính, nên phần còn lại lấy từ `modelUsage` của kết quả cuối.
  - `modelUsage` tính theo model và cộng dồn cho cả phiên, gồm subagent và các lệnh gọi phụ (cùng các lệnh gọi với `total_cost_usd`).
  - Phần chưa báo theo từng tin nhắn được gửi theo model là `<session>:rest:<model>` khi phiên kết thúc, không nhỏ hơn 0, nên không gì bị đếm hai lần.
  - Tin nhắn subagent được chuyển tiếp (có `parent_tool_use_id`) không bao giờ tính theo từng tin nhắn.

## Worker Codex

Trên máy chạy worker, cài Codex CLI và Bun, đăng nhập bằng `codex login`, rồi clone repo này. Sau đó chạy adapter từ thư mục repo:

```bash
bun install --frozen-lockfile
TICKET_ACTOR=review TICKET_TOKEN_FILE="$HOME/.ticket-channel/review.token" \
  bun run codex-worker \
  --cwd /duong/dan/tuyet/doi/toi/project-worker
```

Giữ lệnh này chạy. Muốn dùng OAuth, đặt `TICKET_OAUTH_CONFIG` thay cho `TICKET_TOKEN_FILE`. Worker Codex trên Linux cần `setpriv` của util-linux để App Server chết theo khi adapter bị kill.

**Thread.** Khi khởi động, adapter mở một tiến trình Codex App Server và giữ nó suốt vòng đời của mình. Mặc định mỗi ticket chạy trong một thread mới được lưu trên đĩa. Chat và lệnh dừng nhắm vào turn của ticket đang chạy. Chat của người vận hành lúc rảnh có thread riêng, giữ cho các tin nhắn tiếp theo trong 30 phút hoặc đến khi một ticket bắt đầu. Dùng `--reuse-thread` để chạy mọi ticket trong một thread lâu dài duy nhất (`--thread-file ĐƯỜNG_DẪN` để đổi chỗ file); khi đó adapter lưu ID sau turn đầu tiên và thoát nếu không tiếp tục được thread đã lưu.

**Sandbox.** Mặc định Codex chạy ở chế độ workspace: chỉ ghi được thư mục làm việc (`--cwd`), lệnh không có mạng và không bao giờ hỏi phê duyệt. Thêm `--writable-root ĐƯỜNG_DẪN` (lặp lại được) cho thư mục khác cần ghi, ví dụ `.git` dùng chung của worktree, và `--network on` để có mạng (server test loopback, PostgreSQL). Với `--sandbox full` (hoặc `TICKET_CODEX_SANDBOX=full`) Codex chạy với `danger-full-access`: không sandbox, toàn quyền đĩa và mạng, vẫn không hỏi phê duyệt. Chỉ dùng trên máy dành riêng cho worker. `--writable-root` và `--network` bị từ chối khi dùng `--sandbox full`. Worker ghi log sandbox thực tế khi khởi động, ví dụ `Codex sandbox: full (danger-full-access, network on)`, và thread được tiếp tục sẽ chuyển sang sandbox đó.

**Thời hạn.** Timeout mặc định của mỗi ticket là 2700 giây (45 phút). Dùng `--timeout SO_GIAY` để thay đổi. Worker gửi một cảnh báo trước hạn 5 phút, hoặc khi đã dùng 70% thời gian nếu timeout dưới 10 phút. Đến hạn, worker ngắt turn và kèm báo cáo có nội dung gần nhất nếu có. Nếu câu trả lời hoàn tất trước khi lệnh ngắt có hiệu lực, worker giữ kết quả bình thường. Mỗi yêu cầu tới App Server hết hạn sau 60 giây (`--rpc-timeout SO_GIAY`).

**Lỗi và dừng.** Khi dừng sạch, adapter cho App Server tối đa 5 giây để dừng. Nếu không tiếp tục được thread cho ticket có `continue_of`, worker mở phiên mới. Lỗi khi chạy ticket được báo là ticket thất bại. Nếu tiến trình App Server dừng, adapter báo ticket đang chạy là thất bại, không nhận thêm ticket nào và thoát với mã lỗi khác 0. Adapter không tự khởi động lại App Server.

**Chat và Stop.** Tin nhắn của người vận hành gửi lúc ticket đang chạy được thêm vào turn đang chạy (`turn/steer`). Tin nhắn đến trong lúc adapter đang nhận ticket hoặc đang nén thread sẽ được giữ lại và chuyển vào turn ngay khi turn bắt đầu. Tin nhắn về một ticket khác không được chuyển vào turn. Khi không có ticket nào chạy, adapter trả lời rằng không có gì để điều hướng. Yêu cầu dừng sẽ ngắt turn, hoặc bỏ qua turn nếu nó chưa bắt đầu, rồi báo ticket thất bại với "Stopped by operator".

### Hai tài khoản Codex trên một máy

Codex giữ đăng nhập, phiên và cài đặt trong một thư mục, mặc định là `~/.codex`. Mỗi tài khoản thêm cần một thư mục riêng, đặt trong `~/.ticket-channel` để phiên Claude không nhìn thấy:

```bash
install -d -m 700 ~/.ticket-channel/codex-home-review2
CODEX_HOME=~/.ticket-channel/codex-home-review2 codex login --device-auth
```

Sau đó thêm `CODEX_HOME=/home/you/.ticket-channel/codex-home-review2` (đường dẫn tuyệt đối) vào file env của worker đó, `~/.config/ticket-channel/review2.env`, rồi khởi động [service](#chạy-như-một-service) của nó.

Thư mục phải tồn tại và tài khoản Unix chạy service phải có quyền đọc và truy cập thư mục. Không đặt `CODEX_HOME` cho worker dùng `~/.codex`. Nếu sao chép cấu hình từ tài khoản khác, hãy bỏ các thiết lập vị trí lưu trữ như `sqlite_home` và `CODEX_SQLITE_HOME` hoặc đặt chúng thành đường dẫn riêng cho từng tài khoản. Namespace PID của Codex dùng chung hệ thống tệp với máy chủ. Dùng các tài khoản Unix khác nhau nếu cần cách ly hệ thống tệp giữa các tài khoản Codex.

[Giao thức Codex App Server](https://developers.openai.com/codex/app-server) (tiếng Anh)

## Worker Antigravity hoặc Gemini

Worker agent ACP chạy ticket bằng một agent nói Agent Client Protocol qua stdio. Profile mặc định là Antigravity CLI của Google (`agy`). Gemini CLI với API key là profile thay thế. Với broker, worker luôn là worker Gemini: client `gemini-worker`, loại phiên `gemini`, nguồn mức dùng `gemini`.

**Cài một worker `agy`** (ở đây dùng ID `agy1`):

1. `agy` được cài ở `~/.local/bin/agy` (nó tự cập nhật). Đăng nhập một lần trong tmux: `agy acp --login` (đăng nhập không cần trình duyệt).
2. Tạo ID cho worker và chép token vào `~/.ticket-channel/agy1.token` ([Thêm một worker](#thêm-một-worker)).
3. Ghi nhãn tài khoản hiển thị trên dashboard vào `~/.ticket-channel/agy1.account`, ví dụ email mà `agy` hiện ở dòng "Logged in as <email>". `agy` không có file tài khoản nào worker đọc được, nên thiếu nhãn này thì dashboard không hiện tài khoản.
4. Chạy adapter và để nó chạy, bằng tay (trong `tmux` chẳng hạn) hoặc như một [service](#chạy-như-một-service):

```sh
TICKET_ACTOR=agy1 TICKET_BROKER=http://127.0.0.1:8765 \
  bun run gemini-worker --cwd /duong/dan/tuyet/doi/toi/project-worker
```

Rồi kiểm tra trên dashboard:

- agy1 đang online, có nhãn Gemini và nhãn tài khoản;
- có bốn cửa sổ mức dùng, với họ model đang dùng là họ giới hạn;
- ô chọn model liệt kê các model, mỗi model kèm effort của riêng nó;
- nút Refresh chạy được.

**Profile.** `--profile agy|gemini` (hoặc `TICKET_AGENT_PROFILE`, mặc định `agy`) chọn profile. `--agent-cmd "CHƯƠNG_TRÌNH THAM_SỐ"` (hoặc `TICKET_AGENT_CMD`) thay lệnh của profile. Lệnh được tách như argv: không qua shell, hỗ trợ ngoặc `'…'` và `"…"`, và lệnh rỗng là lỗi.

| Profile | Lệnh | Danh tính trên dashboard | Mức dùng | Model |
|---|---|---|---|---|
| `agy` (mặc định) | `agy acp --dangerously-skip-permissions --disable-telemetry` | `TICKET_ACCOUNT`, nếu không thì `~/.ticket-channel/<actor>.account` | `agy usage` | từ ACP; `agy models` khi ACP không báo model nào |
| `gemini` | `gemini --acp --approval-mode yolo --skip-trust` | email đang dùng trong `~/.gemini/google_accounts.json` | chỉ token | từ ACP; `-m MODEL` ở tiến trình mới khi thiếu set_model |

- **`--dangerously-skip-permissions`** làm `agy` chạy mọi lệnh gọi công cụ mà không hỏi. Điều đó gồm sửa file và chạy lệnh trong thư mục dự án và bất cứ đâu agent chạm tới được. `--disable-telemetry` tắt telemetry của nó. Yêu cầu `session/request_permission` nào vẫn đến sẽ được trả lời bằng lựa chọn cho phép, chọn theo loại (`allow_always` trước, nếu không thì `allow_once`). Chỉ dùng worker trên máy hoặc thư mục dành riêng cho nó.
- **Gemini CLI (thay thế).** Từ 2026-06-18, nó chỉ chạy với Gemini API key trả phí, Vertex AI, hoặc Code Assist Standard/Enterprise; đăng nhập Google cá nhân không còn dùng được. Đặt `GEMINI_API_KEY` (hoặc thiết lập Vertex) trong môi trường của worker và đặt `TICKET_AGENT_PROFILE=gemini`. `--skip-trust` chỉ tin cậy thư mục dự án trong lần chạy đó.

**Mức dùng**

Worker chạy `agy usage` không qua shell (hạn 20 giây, giới hạn dung lượng đầu ra) khi kết nối, mỗi `TICKET_AGENT_USAGE_SECONDS` (mặc định 300) và khi bấm Refresh trên dashboard.

- Mỗi dòng cách nhau bằng tab: nhóm, cửa sổ, phần trăm **còn lại**, và thời điểm reset theo UTC, ví dụ `Gemini Models<TAB>Five Hour Limit Remaining<TAB>100%<TAB>2026-12-04T15:11:02Z`.
- Chúng thành tối đa bốn cửa sổ: `gemini_five_hour` và `gemini_weekly` ("Gemini · 5 hours", "Gemini · weekly"), cùng `other_five_hour` và `other_weekly` ("Claude/GPT · 5 hours", "Claude/GPT · weekly").
- Phần trăm đã dùng bằng 100 trừ phần còn lại. Thời điểm reset năm 1970 nghĩa là không có.
- **Chỉ họ model đang dùng mới giới hạn worker.** Model hiện tại quyết định họ: model có "gemini" trong ID hoặc nhãn là Gemini, model khác là Claude/GPT, và chưa biết model thì tính là Gemini. Cửa sổ của họ còn lại được gửi với `limiting: false`, nên ở 100% chúng chỉ cảnh báo ("other_weekly 100% (not in use)"). Các cờ này được gửi lại sau mỗi lần đổi model.
- Khi lệnh lỗi, worker không gửi cửa sổ nào và ghi một dòng cảnh báo vào log (email và token được che), và không bao giờ chặn worker. Lỗi gồm chưa đăng nhập, mã thoát khác 0, hết hạn chờ, và đầu ra không đọc được.
- Lỗi quota và rate limit của prompt vẫn chặn, và hết sau thời gian lỗi gợi ý hoặc `TICKET_GEMINI_QUOTA_TTL_MINUTES` (mặc định 60). Rate limit hết sau gợi ý hoặc 10 phút. Chặn billing kéo dài tới khi một prompt thành công hoặc worker khởi động lại.

**Model**

Worker lấy theo những gì agent báo, theo thứ tự:

1. tùy chọn cấu hình ACP thuộc loại `model` (và `thought_level` làm effort), đặt ngay bằng `session/set_config_option` và áp dụng cho mọi phiên mới trước prompt của nó;
2. `models` của phiên, đặt ngay bằng `session/set_model` khi lệnh này chạy được và áp dụng cho mọi phiên mới;
3. với `agy`, đầu ra của `agy models` khi ACP không báo model nào.

Nếu không đổi ngay được, thay đổi được báo là có hiệu lực khi khởi động lại. Profile Gemini khởi động lại với `-m MODEL`. `agy acp` không có tham số model, nên với `agy` worker mở một phiên ACP mới và báo model mà agent cho biết nó đang chạy.

Với profile `agy`, nó chạy `tier` của ticket theo bảng tier agy của người vận hành, và nhận `model` cùng `effort` tường minh từ danh sách cho phép của agy (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `claude-opus-5-5`, `claude-sonnet-5-5`; `xhigh` chỉ cho `gemini-4-*`); profile Gemini CLI chạy model mặc định của chính nó. Với profile `agy`, worker này cũng cho AI tool `ask_master`, kèm giới hạn: nó là một MCP server truyền trong `session/new` (agent thấy tên `mcp_ticket_ask_master`), `toolSummary` bị bỏ qua, không có ở chế độ `--reuse-session`, và profile Gemini CLI không có tool này ([docs/ask-master.md](../ask-master.md#the-worker-adapters), tiếng Anh).

**Phiên, chat và dừng**

Mỗi ticket là một prompt, và kết quả là tin nhắn cuối của AI.

- **Mỗi ticket một phiên mới (mặc định).** Ticket chạy trong một phiên ACP mới (`session/new`) bên trong cùng tiến trình agent. File `~/.ticket-channel/<actor>.session` cũ bị bỏ qua và xóa khi khởi động. Dùng `--reuse-session` để giữ một phiên lâu dài duy nhất qua các ticket và các lần khởi động lại (`session/load` khi `initialize` báo `loadSession`, lưu trong `--session-file`).
- **Chat.** ACP không thể thêm dữ liệu vào prompt đang chạy, nên chat của người vận hành trong lúc chạy ticket được xếp hàng thành prompt kế tiếp trong phiên của ticket đó. Chat lúc rảnh mở một phiên chỉ để chat, giữ tới khi rảnh 30 phút (`--chat-idle SO_GIAY`, mặc định `1800`) hoặc một ticket bắt đầu, rồi bỏ (token của nó được báo với `ticket_id: null`).
- **Dừng sạch (`SIGTERM`/`SIGINT`).** Worker ngừng nhận ticket mới, gửi `session/cancel` tới prompt đang chạy (chờ 5 giây, rồi `SIGKILL` nhóm tiến trình của AI), báo ticket đang chạy thất bại `"worker stopped"`, gọi `POST /v1/session/release` (cố gắng hết sức, 5 giây), dừng và thu dọn nhóm tiến trình của AI để không còn tiến trình mồ côi, rồi thoát mã 0.
- **Reset, sập và hết hạn.** Phiên bị reset thì thoát mã 3, phiên bị ghim chỗ khác thì thoát mã 4 (không giải phóng ghim). Thông báo và yêu cầu lạ được ghi log một lần rồi bỏ qua. Nếu tiến trình AI thoát bất ngờ, nó được khởi động lại với backoff (ticket đang chạy thất bại). Mỗi ticket có hạn 45 phút (`--timeout`, mặc định 2700 giây). Câu trả lời `BLOCKED:`, lời từ chối hoặc lỗi đều làm ticket thất bại. Hết hạn hoặc có lệnh dừng, worker gửi `session/cancel`. Nếu prompt chưa kết thúc sau `--cancel-grace`, worker dừng nhóm tiến trình của agent rồi khởi động lại. Khi hết hạn, agy kèm tin nhắn có nội dung gần nhất của agent nếu có. ACP không gửi được cảnh báo khi prompt đang chạy, nên agy bỏ qua cảnh báo giữa turn.

## Cô lập tiến trình của phiên

Phần này áp dụng cho worker Codex và ACP. Worker Claude có [sandbox](#sandbox) riêng, chặt hơn.

Trên Linux, App Server của Codex chạy trong một pid namespace của bubblewrap: `setpriv --pdeathsig KILL -- /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- codex app-server --listen stdio://`. Tiến trình nền mà phiên tách ra (`setsid`, `nohup`, double fork) vẫn nằm trong namespace, nên **Stop** hoặc **timeout** của ticket sẽ diệt chúng cùng cả cây tiến trình của phiên, và chúng chết cùng agent hoặc worker. AI chạy qua ACP được bọc theo cách tương tự; lệnh bên trong là `agy acp --dangerously-skip-permissions --disable-telemetry`. Thiết kế và bằng chứng (tiếng Anh): [docs/design/g13-session-containment.md](../design/g13-session-containment.md).

- **Không làm gì.** Không che file nào: phiên thấy cùng hệ thống file, mạng và thông tin đăng nhập (`--dev-bind / /`). Đây không phải ranh giới bảo mật.
- **Khi nào dọn dẹp.** Chỉ khi Stop và khi timeout. Sau khi ticket kết thúc bình thường, tiến trình đã tách ra vẫn sống cho đến khi agent khởi động lại. (Trình chạy tool của Codex và `agy` thường tự dọn tiến trình con tách nền khi lệnh gọi tool kết thúc; cơ chế cô lập xử lý những tiến trình thoát khỏi bước dọn đó.)
- **`sudo` và chương trình setuid không dùng được bên trong**, vì phiên chạy với no-new-privileges. Các unit systemd đã đặt `NoNewPrivileges=yes`.
- **Mã thoát 5.** Khi khởi động, worker chạy preflight (pid namespace mới, và một canary tách rời phải chết cùng wrapper). Nếu thiếu bwrap, thiếu profile AppArmor của nó, hoặc kiểm tra thất bại, worker ghi lý do và thoát với mã 5. Unit không khởi động lại khi gặp mã 5. Worker không bao giờ quay về chạy agent mà không cô lập.
- **Công tắc khẩn cấp.** `TICKET_SESSION_CONTAINMENT=off` (trong file env của actor) hoặc `--no-containment` chạy agent không cô lập. Worker ghi `WARNING: session containment is off ...` khi khởi động và gửi một lần vào chat dashboard. Gỡ công tắc để cô lập trở lại.
- **Đường thoát còn lại.** Vẫn có thể thoát có chủ ý qua user manager (`systemd-run --user` qua D-Bus) hoặc `ssh localhost`. `crontab` và `at` bị no-new-privileges chặn.

## Ngữ cảnh mới cho mỗi ticket

Theo mặc định, adapter mở ngữ cảnh agent mới cho mỗi ticket. Với vòng sửa lỗi cần giữ ngữ cảnh, xem [Tiếp tục một ticket](coordinators.vi.md#tiếp-tục-một-ticket).

| Adapter | Mỗi ticket | Chat lúc rảnh | Giữ một ngữ cảnh lâu dài |
| --- | --- | --- | --- |
| Codex (`codex-worker`) | thread mới được lưu trên đĩa trong App Server duy nhất | thread riêng, giữ 30 phút hoặc đến khi có ticket | `--reuse-thread` (`--thread-file PATH`) |
| ACP (`gemini-worker`) | `session/new` mới trong tiến trình agent duy nhất | phiên riêng, giữ 30 phút hoặc đến khi có ticket | `--reuse-session` (`--session-file PATH`) |
| Claude (`claude-worker`) | tiến trình `claude -p` mới với `--session-id` mới | tiến trình chat riêng, giữ `--chat-idle` giây hoặc đến khi có ticket | không có |

Token của chat lúc rảnh được báo với `ticket_id: null` (chat/idle). File `.thread` và `.session` cũ bị bỏ qua và xóa, trừ khi có cờ reuse.

## Kích thước context

Phiên compact trước khi context vượt các ngưỡng này (token). Giá trị rỗng hoặc không đặt là mặc định; giá trị khác phải là chữ số thập phân trong khoảng, nếu không worker thoát ngay khi khởi động với lỗi.

| Biến | Mặc định | Khoảng | Ý nghĩa |
|---|---|---|---|
| `TICKET_CLAUDE_AUTOCOMPACT_WINDOW` | `150000` | `100000..1000000` | Worker Claude: `autoCompactWindow` trong `settings.json` của worker. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (biến sẽ ghi đè nó), `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` và `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` không bao giờ tới được phiên. |
| `TICKET_CODEX_AUTOCOMPACT` | `150000` | `100000..1000000` | Worker Codex: `model_auto_compact_token_limit` trong cấu hình của mọi thread (thread/start và thread/resume). |

Phiên agy và Gemini CLI không có cài đặt này.

**Ngưỡng compact đo được (Claude).** Claude Code compact ở khoảng ngưỡng trừ đi phần dự trữ chừng 30K token, không phải đúng ở ngưỡng: với ngưỡng 100000, một phiên đã compact ở khoảng 68K context (đo ngày 2026-12-14). Với mặc định 150000, hãy dự kiến compact quanh 115K đến 120K. Chọn ngưỡng bằng mức context chấp nhận được cộng thêm khoảng 30K.

## Model và effort

Mỗi thẻ worker ở tab Workers của dashboard có ô chọn **Model** và **Effort**. Các ô liệt kê những gì worker đó đã báo, và **Default** nghĩa là dùng thiết lập riêng của client. Admin đổi chúng ở đó (`PUT /api/workers/<id>/model-config {"model", "effort"}` với phiên dashboard).

- Coordinator thấy `model_config` của từng worker trong `list_workers` nhưng không đổi được, vì nhóm worker là dùng chung. Với từng ticket, coordinator dùng `tier`, `model` và `effort` ([Giao ticket](coordinators.vi.md#giao-ticket)).
- Thao tác `set_worker_model` của broker làm việc tương tự và chỉ dành cho admin; không client nào có tool này. Nó chỉ nhận các cặp trong danh sách cho phép: `claude-sonnet-5-5` medium, `claude-opus-5-5` medium hoặc high, `sol-latest` medium hoặc high; trên worker agy là `gemini-4-neon` medium hoặc high, `claude-sonnet-5-5` high.
- Lựa chọn được kiểm tra theo báo cáo gần nhất của worker. Chưa có báo cáo thì trả về 409 "worker has not reported its models". Model hoặc effort không có trong báo cáo thì trả về 400.
- Mỗi thay đổi được ghi audit là `model_config_set`.
- Broker lưu lựa chọn qua các lần khởi động lại. Nó đẩy lựa chọn tới worker khi lựa chọn thay đổi và mỗi khi worker kết nối lại. Worker áp dụng rồi báo lại.
- Ghi chú trên thẻ worker kết thúc bằng "· set by \<ID admin\>" khi admin dùng `set_worker_model` ("· set by master" với thay đổi coordinator làm ở phiên bản cũ).

Cách từng client áp dụng:

| Client | Có hiệu lực | Cách làm |
|---|---|---|
| Worker Claude | ticket hoặc chat kế tiếp | mọi phiên mới chạy với `--model` và `--effort`; worker báo các alias và danh mục model của Claude Code 2.1.336, cùng danh sách với `channel.py` |
| Worker Codex | turn kế tiếp | model và effort đi vào `turn/start` kế tiếp (danh sách model lấy từ `model/list` của App Server) |
| Worker agent ACP (Antigravity hoặc Gemini CLI) | ngay lập tức | tùy chọn cấu hình ACP của agent (model và thought_level, nên có thể có effort) bằng `session/set_config_option`, nếu không thì `session/set_model`, đặt lại sau mỗi lần khởi động lại. Nếu không đổi ngay được thì có hiệu lực khi khởi động lại: Gemini khởi động lại với `-m`, còn `agy` (không có tham số model) mở phiên mới và báo model agent đang chạy. |
| Watcher Claude Code | phiên kế tiếp | `channel.py` ghi `model` và `modelSettings["<ID model chuẩn>"].effortLevel` vào `~/.claude/settings.json` (hoặc `$CLAUDE_CONFIG_DIR/settings.json`, hoặc `TICKET_CLAUDE_SETTINGS` nếu được đặt). Việc ghi là nguyên tử, giữ các khóa khác, lưu bản sao `.bak-` có dấu thời gian (giữ 5 bản mới nhất), và không ghi đè file mà Claude Code vừa đổi. Thay đổi có hiệu lực khi phiên Claude Code khởi động lại. Default (null) để nguyên file. |

Trạng thái:

- `in_sync`: worker đang chạy đúng cấu hình đã chọn, hoặc chưa chọn gì.
- `pending`: lựa chọn chưa được áp dụng.
- `restart`: lựa chọn đã lưu nhưng có hiệu lực ở phiên sau (Claude).
- `unsupported`: client không áp dụng cấu hình được đẩy tới (client cũ).
- `offline`: worker chưa kết nối.

Coordinator chạy Claude Code qua plugin cũng có thẻ, nên bạn có thể đặt cố định model cho nó ở đó, ví dụ Opus với effort high.

## Subagent

Báo cáo model config có thêm `subagents: [{role, model, effort}]` (tối đa 8). Broker lưu lại và hiện trong `GET /api/model-config` và, chỉ đọc, trong `list_workers` `model_config.subagents`:

- **Claude:** `hard` (Opus, effort high) và `bulk` (Sonnet, effort high), truyền vào mọi phiên bằng `--agents`;
- **Codex:** `multi_agent_v2` với Sol mới nhất ở effort medium và Terra mới nhất ở effort high, tìm từ `model/list` khi khởi động; model chính không đổi;
- **ACP:** không có.

Codex CLI 0.173.0 bật `features.multi_agent_v2` trong cấu hình thread. Adapter tìm ID Sol và Terra mới nhất từ `model/list` rồi cung cấp file role với effort lần lượt là medium và high. Họ model nào không có thì bỏ qua. Với `--reuse-thread`, các role được khai báo khi mở thread, và model của chúng được làm mới khi danh mục thay đổi. Model và effort chính vẫn lấy từ cấu hình chính của worker hoặc lựa chọn trên dashboard.

## Worker sẵn sàng hay không

Broker không bao giờ giao việc mới cho worker không làm được. Một worker **không sẵn sàng** khi nó offline (không kết nối và không có phiên được ghim), khi client báo nó bị chặn, hoặc khi một cửa sổ quota không phải Fable đạt 100% và chưa tới giờ reset. Cửa sổ đã qua giờ reset được coi là đã reset. Cửa sổ Fable đạt 100%, dữ liệu mức dùng cũ hơn 6 giờ và chưa có báo cáo mức dùng chỉ là cảnh báo.

- **Bị chặn.** Báo cáo mức dùng có thể kèm `"blocked": {"reason": "credits" | "billing" | "quota" | "rate_limit", "message", "since"}`, gửi trong mọi báo cáo cho tới khi hết chặn. Worker Codex đặt nó khi một turn thất bại vì hết credit, lỗi thanh toán, quota hoặc rate limit; credit và thanh toán hết chặn khi một turn hoàn thành: turn của ticket, hoặc turn rất nhỏ mà worker tự thử 30 phút một lần và khi bấm **Refresh** trong lúc bị chặn. Workspace ChatGPT Team cũng trả lời "out of credits" khi dùng hết một cửa sổ quota của gói; nếu có cửa sổ từ 95% trở lên, worker báo `quota` và sẵn sàng lại khi cửa sổ đó reset. Các trường hợp quota và rate limit khác hết chặn khi mọi cửa sổ trở lại dưới 100%. Watcher Claude đặt `quota` khi lần dò Fable bị từ chối 429 chung, và gỡ khi lần dò thành công hoặc status line còn dư; từ chối riêng cho model Fable chỉ thành cửa sổ Fable ở 100%, không phải chặn.
- **`list_workers`** cho biết mỗi worker `available`, `reason` (ví dụ `out of credits since 2026-12-04T04:17Z` hoặc `quota five_hour 100% until 2026-12-04T06:31Z`), `kind`, `until`, `since`, `warnings` và tóm tắt mức dùng. Hãy xem `available` và `reason` trước khi giao việc.
- **`assign_task`** từ chối ticket mới cho worker không sẵn sàng với `409 worker unavailable: <reason>`. `force: true` vẫn giao và ghi sự kiện `assign_forced` kèm người đã ép; chỉ dùng khi người vận hành yêu cầu rõ ràng. Giao lại ticket đã có và ticket đang chạy không bị ảnh hưởng. Giao cho worker chưa từng kết nối cũng bị từ chối, trừ khi ép.
- **Dashboard.** Thẻ worker và thẻ Accounts hiện nhãn ("Unavailable: out of credits", "Quota reached until 14:20") và các cảnh báo. Trong form New ticket, worker không sẵn sàng bị làm mờ kèm lý do; chọn nó sẽ hiện **Send anyway**, gửi `force: true` (`POST /api/tickets`). Các lần ép giao hiện là `assign_forced` trong History.

Vì vậy worker offline không nhận được việc mới, nhưng vẫn giữ các ticket đã giao và nhận chúng khi quay lại.

## Nhãn tài khoản

Dashboard hiển thị mỗi worker đang chạy bằng tài khoản nào. Nhãn không bao giờ là token hay key, và bị bỏ qua nếu không phải 1 đến 200 ký tự ASCII in được. Mục đầu tiên có giá trị trong danh sách sau được dùng:

| Client | Thứ tự |
|---|---|
| Plugin Claude Code | `TICKET_ACCOUNT`; dòng đầu của `~/.ticket-channel/<actor>.account`; file dùng chung cũ `~/.ticket-channel/account`; email trong `~/.claude.json`; "API key" khi có `ANTHROPIC_API_KEY` |
| `claude-worker` | `TICKET_ACCOUNT`; `~/.ticket-channel/<actor>.account` |
| `codex-worker` | `TICKET_ACCOUNT`; `~/.ticket-channel/<actor>.account`; "API key" khi đăng nhập bằng API key; email của lần đăng nhập trong `$CODEX_HOME/auth.json` (mặc định `~/.codex/auth.json`) |
| `gemini-worker` | xem [bảng profile](#worker-antigravity-hoặc-gemini) |

- Đặt `TICKET_ACCOUNT_FILE` để dùng một file khác (với plugin: thay cho cả hai file).
- Dùng file này khi phiên đăng nhập bằng token dài hạn: watcher được kết nối lại bằng `/mcp` sẽ đọc lại file, nhưng không thấy giá trị env mới. File không hợp lệ bị bỏ qua kèm một cảnh báo. Nhãn này nằm trong header `X-Ticket-Account` của mỗi kết nối WebSocket.
- Worker Codex không bao giờ đọc file dùng chung `~/.ticket-channel/account`, vì file đó chứa tài khoản Claude khi cả hai chạy trên cùng một máy. Email được đọc từ ID token chỉ để hiển thị; adapter không bao giờ gửi hay ghi log token.

## Dừng, khởi động lại và mã thoát

Broker *ghim* mỗi ID vào phiên đầu tiên kết nối bằng ID đó, nên hai tiến trình không thể cùng đóng vai một worker.

**Dừng sạch và giải phóng phiên.** Khi nhận SIGTERM hoặc SIGINT, mọi adapter làm theo thứ tự:

1. ngừng nhận ticket mới;
2. hủy hoặc kill agent của ticket đang chạy (chờ 5 giây, rồi SIGKILL nhóm tiến trình);
3. báo ticket thất bại "worker stopped";
4. gọi `POST /v1/session/release` (cố gắng hết sức, tối đa 5 giây);
5. thoát mã 0.

Phía broker:

- **Chỉ phiên đang giữ ghim:** broker chỉ bỏ ghim nếu ghim thuộc chính phiên gọi (nếu không thì 409).
- **Ticket còn chạy:** đánh dấu thất bại "worker stopped (session released)", như khi reset ghim. Broker ghi sự kiện `session_released` và trả `{released: true}`.
- **Sau đó:** phiên đã giải phóng không ghim lại được nữa (409, kể cả sau khi broker khởi động lại), nhưng một tiến trình mới thì ghim bình thường mà không cần admin reset.
- **Thông báo:** worker không gây thông báo nào cho tới khi nó ghim lại.

Adapter dừng theo cách này thì chỉ cần chạy lại. Nếu nó bị kill hoặc sập và để lại ghim, bấm **Reset session** trên thẻ của worker (`POST /api/actors/<id>/reset-session`) rồi chạy lại.

Coordinator cũng làm được việc này bằng tool `reset_worker`, trong giới hạn: worker đang offline và đã vắng ít nhất 2 phút (broker cũng phải chạy được chừng đó), và ticket còn đang chạy trên worker (nếu có) là của chính coordinator đó. Ticket ấy bị đánh dấu thất bại. Worker đang online, hoặc đang giữ ticket của người khác, thì chỉ admin reset được.

| Mã thoát | Ý nghĩa |
|---|---|
| 0 | Dừng sạch |
| 2 | Launcher thấy một thiết lập bị thiếu hoặc sai |
| 3 | Admin đã reset phiên. Ticket đang chạy bị ngắt và broker đánh dấu nó thất bại. |
| 4 | ID đang được ghim vào phiên khác (409) |
| 5 | [Sandbox](#sandbox) hoặc [cơ chế cô lập](#cô-lập-tiến-trình-của-phiên) không hoạt động |

Sau mã 3 và 4, adapter không kết nối lại và không giải phóng ghim; hãy khởi động lại để ghim phiên mới. Watcher Claude Code gặp tình huống tương tự sẽ ngừng kết nối lại và các tool của nó báo rằng cần khởi động lại phiên.

**Không tiến trình mồ côi.** Tiến trình agent của từng ticket chạy trong nhóm tiến trình riêng và bị kill khi ticket kết thúc hoặc adapter thoát. App Server và tiến trình ACP lâu dài chết cùng adapter. Trên Linux việc này dùng `setpriv --pdeathsig`.

## Chạy như một service

`deploy/systemd/` có `ticket-codex@.service`, `ticket-gemini@.service` và `ticket-claude-worker@.service`.

- **Unit:** `%i` là ID của worker. Mỗi unit đọc `%h/.config/ticket-channel/%i.env` và chạy launcher tương ứng trong `deploy/bin/` (cài vào `~/.local/bin`), với `Restart=on-failure`, `RestartPreventExitStatus=3 4 5`, `KillMode=mixed` và `TimeoutStopSec=45` (việc giải phóng phiên có thể thử lại tới 30 giây khi broker bận), và ghi log vào journal.
- **Launcher:** mỗi launcher kiểm tra môi trường (thiếu giá trị thì thoát mã 2), chuyển vào `TICKET_RUNTIME` rồi `exec` Bun, nên chính adapter nhận SIGTERM.
- **Môi trường:** `TICKET_ACTOR`, `TICKET_BROKER`, `TICKET_TOKEN_FILE`, thư mục dự án (`TICKET_CWD` hoặc tham số 1), và tùy chọn `TICKET_RUNTIME` (checkout của repo này, mặc định `~/ctc-runtime`) và `TICKET_TIMEOUT`. Launcher Claude cần thêm `CLAUDE_CODE_OAUTH_TOKEN`, token của lần đăng nhập sẵn có (hoặc `ANTHROPIC_API_KEY`), lấy từ file môi trường riêng của systemd (quyền 0600); không bao giờ đặt nó trong `~/.bashrc`.
- **Cách cài** (tiếng Anh): [Prepare a VM](../../deploy/systemd/README.md#prepare-a-vm) (`loginctl enable-linger`, `setpriv`, các file env), [launcher](../../deploy/systemd/README.md#launchers) và [cách một unit hoạt động](../../deploy/systemd/README.md#how-a-unit-behaves). Runbook đó cũng hướng dẫn chuyển worker từ tmux sang systemd và quay lại.
