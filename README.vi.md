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

Để dùng remote MCP với OAuth và cookie dashboard `Secure`, đặt URL công khai trước khi chạy: `TICKET_PUBLIC_URL=https://tickets.example.com docker compose up -d`. Broker cũng nhận cờ `--public-url`. Dashboard nằm ở `/dashboard/`, chỉ token admin đăng nhập được (tạo bằng `add-admin`, xem [Nhiều coordinator và admin](#nhiều-coordinator-và-admin)); token của coordinator không còn mở được dashboard.

Trên điện thoại (màn hình hẹp hơn 720 px), dashboard có thanh ứng dụng cố định ở trên. Nút menu trên thanh này, hoặc vuốt từ mép trái, mở ngăn kéo chứa các mục điều hướng, menu giao diện và Sign out. Overview dùng các ô đếm thu gọn, và bố cục máy tính không đổi.

Biểu tượng ứng dụng và tiêu đề **Ticket broker** ở đầu trang dẫn về Overview (trên điện thoại là biểu tượng trên thanh ứng dụng), và dashboard có favicon, biểu tượng màn hình chính và web app manifest. Thẻ **Token usage** trên Overview hiển thị token hôm nay và trong 7 ngày, **Spent (API key)** và **API-equivalent (estimate)** trong 7 ngày, cùng biểu đồ 7 ngày có tooltip cho từng ngày; **View usage →** mở tab Usage. Trên tab Workers, màn hình rộng hiển thị tối đa 3 thẻ mỗi hàng, và mỗi phần của thẻ (tài khoản, huy hiệu, lease, model, số đếm, mức dùng, thao tác) bắt đầu ở cùng độ cao trên mọi thẻ trong hàng. Trong **Settings → Notifications**, Cooldown, Max/min và **Save settings** nằm trên hàng tiêu đề của Notification events. Xem [dashboard/README.md](dashboard/README.md).

ID actor của coordinator là `A`, trừ khi bạn đặt `TICKET_COORDINATOR=master` (hoặc truyền `--coordinator master` cho `serve`, `init` và `add-worker`); khi đó `init` tạo `data/keys/master.token` và broker yêu cầu có file này. Mọi actor khác có file token là worker; các coordinator khác và admin là identity trong database ([Nhiều coordinator và admin](#nhiều-coordinator-và-admin)). Dashboard và hướng dẫn `/mcp` gọi coordinator bằng ID của nó, hoặc bằng `TICKET_COORDINATOR_LABEL` (`--coordinator-label`) nếu được đặt; nhãn này không được trùng ID của actor khác. Client hỏi `GET /v1/me` (chỉ cần bearer key, không cần phiên, không ghim) để biết vai trò của mình và ID của coordinator; broker cũ trả 404 thì client coi coordinator là `A`. Muốn đổi tên coordinator đang chạy, xem [Đổi tên coordinator](#đổi-tên-coordinator).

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

**Cập nhật.** Chạy `/plugin marketplace update cc-ticket-channel`, rồi cập nhật (hoặc gỡ và cài lại) `ticket-channel@cc-ticket-channel`, sau đó kết nối lại watcher bằng `/mcp` hoặc khởi động lại phiên. `/plugin` hiển thị phiên bản đã cài (0.21.0 cho bản này).

**Thay đổi trong 0.21.0 (multi-coordinator, đợt 1).** Broker phục vụ nhiều coordinator và một admin ([Nhiều coordinator và admin](#nhiều-coordinator-và-admin)); migration 20 thêm bảng `identities`, cột `tickets.owner` và `ticket_leases.repo`.
- **`channel.py`:** `assign_task` nhận thêm `repo` tùy chọn (`o/n` hoặc URL git của nó), và hướng dẫn cho coordinator yêu cầu gửi nó mỗi khi có `paths`: lease tính theo từng repository. `set_worker_model` không còn trong bộ tool của coordinator (chỉ admin); với từng ticket thì dùng `tier`, `model` và `effort`. Các văn bản nói "coordinator sở hữu ticket này" thay cho "master".
- **Broker:** mỗi coordinator chỉ thấy và điều khiển ticket của chính mình (ticket của chủ khác trả 404); kết quả, câu hỏi và ghi chú đi tới chủ của ticket; `/mcp` từ xa cho coordinator tool `inbox`; dashboard chỉ đăng nhập bằng token admin.
- **Adapter:** worker Claude, Codex và Gemini/agy nhận chat từ mọi coordinator, và lời nhắn steer ghi rõ người gửi.
- **Thay đổi trên giao thức:** `continue_of` không tồn tại giờ trả 404 thay vì 400, để không phân biệt được ticket của chủ khác với ticket không có.

Sau khi cập nhật, kết nối lại watcher một lần bằng `/mcp` (trường `repo`). Khởi động lại các unit worker để chúng nhận chat từ mọi coordinator.

**Thay đổi trong 0.20.0 (cs-m0: file của ticket và credential cho app).**
- **File của ticket.** Ticket có thể mang file đầu vào cho agent và trả file đầu ra cho người tạo. File được lưu một lần trên đĩa của broker theo SHA-256 (`serve --files-dir PATH`, mặc định `ticket-files` cạnh `--database-url-file`) và được đánh chỉ mục trong PostgreSQL (migration 19: `tickets.creator`, bảng `ticket_files`). Kiểu file lấy từ magic bytes, không bao giờ từ tên: PNG, JPEG, WebP hoặc JSON (nếu không: 415); tên `^[A-Za-z0-9._-]{1,120}$`, không bắt đầu bằng dấu chấm (nếu không: 400); 15 MB mỗi file, tối đa 24 file và 120 MB mỗi ticket và mỗi chiều (nếu không: 413). Người tạo stage file bằng `POST /api/files?name=NAME` (body thô; upload chưa gắn hết hạn sau 24 giờ) và gắn tối đa 8 ID đã stage bằng `files` trong `assign_task` (`/mcp`, Code Mode, `channel.py`) hoặc `POST /api/tickets`. Tải về: `GET /api/tickets/<id>/files[/<file>]` (với kiểu đã lưu và `nosniff`). Worker dùng `GET /v1/tickets/<id>/files?direction=in`, `GET /v1/tickets/<id>/files/<file>` và `POST /v1/tickets/<id>/files?name=NAME` (chỉ ticket đang chạy; cùng tên thì thay bản trước). Mỗi upload phát ngay một sự kiện `ticket_file` trên `/api/stream`, trước khi ticket kết thúc. Ticket tạo không có `files` hoạt động như trước.
- **Đồng bộ file ở adapter.** Adapter Claude, Codex và Gemini/agy (ngoài sandbox của agent) ghi file đầu vào vào `.ticket-files/<ticket>/in` trong checkout của worker, bảo agent ghi đầu ra vào `.ticket-files/<ticket>/out` khi ticket có đầu vào hoặc có dòng `FILES: out`, upload mỗi file đầu ra khi file không đổi qua hai lần poll, và xoá thư mục khi ticket kết thúc. Bản sao trong `~/.codex/generated_images` của Codex và `~/.gemini/antigravity-cli/brain` của agy tạo trong lúc chạy ticket cũng bị xoá. Mỗi lần truyền file thử lại tối đa 3 lần khi lỗi mạng, hết thời gian, 5xx, 408 hoặc 429. Khi ticket kết thúc, adapter chờ tối đa 60 giây để các file đầu ra ổn định và upload xong; nếu có file không upload được (sai loại hoặc quá cỡ, hoặc hết lượt thử lại) thì ticket được báo failed với `Could not upload ticket outputs: NAME (reason), ... Files retained in .ticket-files/<ticket>.`, và thư mục cùng các bản sao của công cụ được giữ lại. Với broker chưa có endpoint file (HTTP 404), ticket chạy với prompt gốc, trừ khi ticket có file hoặc dòng `FILES: out`: khi đó ticket failed với `Could not list ticket inputs: ...`.
- **Credential cho app.** `ticket-broker-ts add-app NAME --keys KEYS --workers a,b` in ra token Bearer `app_...` một lần (`<keys>/NAME.token` và `NAME.app.json`, mode 600; nạp khi broker khởi động). App chỉ được dùng `POST /api/files`, `POST /api/tickets`, `GET /api/tickets?goal=`, `GET /api/tickets/<id>[/files[/<file>]]`, `POST /api/tickets/<id>/cancel`, `GET /api/goals`, `GET /api/app/workers` và `GET /api/stream`, tất cả trên listener chính của broker. App chỉ giao cho các worker trong danh sách, ID ticket và goal bắt đầu bằng `NAME-`, và chỉ thấy ticket, file, goal và sự kiện của chính nó: mọi thứ khác là 404. Ticket của app xếp hàng như ticket thường, được acknowledge khi kết thúc và không bao giờ báo hay đánh thức coordinator (không có sự kiện kết quả, không có thông báo Telegram). Dashboard hiển thị file của ticket và nhóm các goal của app.

Kết nối lại watcher một lần bằng `/mcp` sau khi cập nhật (trường `files`). File của ticket và app có hiệu lực khi broker khởi động lại; đồng bộ file ở adapter khi các unit worker khởi động lại.

**Thay đổi trong 0.19.1 (td-hard).**
- **search_tickets của worker chỉ tìm ticket đã kết thúc** (done, failed, cancelled), của bất kỳ worker nào; coordinator vẫn tìm trên mọi ticket. Query và limit được kiểm tra trước khi gọi broker (2..200 điểm mã, không có NUL; limit 1..10), và lỗi từ chối của broker trả về dạng `search_tickets refused (<status>): ...`.
- **Thời hạn tìm kiếm và giới hạn mỗi batch.** Câu truy vấn tìm kiếm chạy với statement timeout tối đa 1,5 giây (giữ nguyên timeout ngắn hơn nếu đã có), chỉ áp dụng cho chính câu đó: trên pool thì trong một transaction riêng, trong batch Code Mode thì đặt cục bộ rồi trả lại ngay sau đó, để Code Mode còn thời gian trong ngân sách 2 giây của batch. Tìm kiếm quá hạn báo lỗi "search_tickets took over 1.5 s; use a longer, more specific query". Một batch Code Mode gọi `search_tickets` tối đa 3 lần: lần thứ 4 bị từ chối bằng một lỗi 400 bắt được ("At most 3 search_tickets calls per Code Mode batch"); phần còn lại của batch vẫn chạy, và batch chỉ thất bại khi script không bắt lỗi đó.
- **Token theo từng lần gọi API của worker Claude.** stream-json của Claude Code in các dòng assistant với `stop_reason: null`, nên 0.19.0 gần như không gửi gì theo từng tin nhắn và mục ngữ cảnh trung bình mỗi lần gọi trên tab Usage trống với worker Claude. Giờ worker gửi một dòng token cho mỗi lần gọi API (gộp các dòng cùng message id), phần còn lại vẫn lấy từ `modelUsage` của phiên, nên tổng không đổi. "Avg context per call" có số liệu cho các phiên Claude bắt đầu sau khi deploy; phiên cũ chỉ có dòng phần còn lại.
- **Bỏ thêm các biến ghi đè compact.** Ngoài `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, worker Claude giờ bỏ cả `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` và `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` khỏi môi trường phiên ở chế độ `--no-sandbox`, vì mỗi biến sẽ tắt hoặc dời ngưỡng compact (môi trường theo allow-list của sandbox vốn không truyền chúng).

Kết nối lại watcher một lần bằng `/mcp` sau khi cập nhật. Thay đổi tìm kiếm có hiệu lực khi broker khởi động lại; dòng token theo lần gọi và việc bỏ biến có hiệu lực khi các unit worker Claude khởi động lại.

**Thay đổi trong 0.19.0 (token-diet).** Worker đọc lại toàn bộ context ở mỗi lần gọi API, nên phiên được giữ ngắn hơn:
- **Ngưỡng compact.** Phiên ticket Claude compact ở 150000 token: worker ghi `autoCompactWindow` vào `settings.json` của chính nó (`TICKET_CLAUDE_AUTOCOMPACT_WINDOW`, 100000..1000000) và bỏ `CLAUDE_CODE_AUTO_COMPACT_WINDOW` khỏi môi trường của phiên, vì biến này ghi đè cài đặt. Thread Codex nhận `model_auto_compact_token_limit` (`TICKET_CODEX_AUTOCOMPACT`, cùng mặc định và khoảng) trong cấu hình thread. Phiên agy/Gemini không đổi. Xem [Kích thước context](#kích-thước-context-token-diet).
- **Lời dặn EXPLORE.** Worker Claude, Codex và agy nhận cùng một quy tắc khám phá (`EXPLORE_POLICY` trong `ts/worker-policy.ts`): đọc `CODEMAP.md` trước nếu repo có, tìm trong các ticket cũ trước khi khám phá, giới hạn output của lệnh, và giao tìm kiếm rộng cho một subagent rẻ chỉ trả về kết luận. `CODEMAP.md` là bản đồ mã của repo.
- **search_tickets** `{query, limit?}` (coordinator: `/mcp`, Code Mode và `channel.py`; worker: qua ask relay hoặc bridge của nó, với Codex là dynamic tool) tìm ticket cũ theo chuỗi con không phân biệt hoa thường trong id, nội dung hoặc kết quả, trả tối đa `limit` (1..10, mặc định 10) kết quả, mới nhất trước, mỗi kết quả có đoạn trích tối đa 200 ký tự. Worker tìm trên mọi ticket, không chỉ ticket của mình (0.19.1: chỉ ticket đã kết thúc).
- **Số liệu context trên Usage.** Tab Usage của dashboard có thêm thẻ "Context per call & per ticket" theo từng actor: số lần gọi API, context trung bình mỗi lần gọi (input + cache read + cache write) và token input mỗi ticket.
- **tools/tok.py** kiểm toán transcript phiên của worker Claude: input theo loại (prompt nền, khám phá, test, ...), context đỉnh và tỉ lệ input của các phiên vượt 150000 token, trong một khoảng ngày (xem [tools/README.md](tools/README.md), tiếng Anh).

Kết nối lại watcher một lần bằng `/mcp` sau khi cập nhật. Worker chỉ nhận lời dặn và cài đặt compact mới sau khi unit của nó khởi động lại.

**Thay đổi trong 0.18.0.** `assign_task` nhận thêm `goal` (1 đến 64 ký tự A-Z, a-z, 0-9, '.', '_', '-', ví dụ `g28`) và `size` (S, M hoặc L, kích thước dự kiến dùng cho ước lượng, độc lập với tier), đều tùy chọn; `get_task` và `list_tasks` hiển thị chúng. Tab Tickets của dashboard có dải theo từng goal (done/total, thời gian còn lại và 'done around HH:MM', số ticket thêm sau khi goal bắt đầu), thanh tiến độ và thời gian còn lại trên mỗi ticket đang chạy (overtime khi vượt p80), ước lượng cho ticket queued và blocked, và bộ lọc theo goal. Ước lượng lấy từ các ticket done trong 14 ngày gần nhất theo size và loại worker. Ticket không có goal vẫn được nhóm theo ID dạng `g28-1`; client cũ không gửi hai trường này vẫn hoạt động.

**Thay đổi trong 0.17.0.** Tier và model theo từng ticket giờ áp dụng cho worker agy (Antigravity): bảng tier có hàng agy (S gemini-4-neon medium, M high, L xhigh), `assign_task` nhận model và effort agy tường minh từ danh sách cho phép (gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, claude-opus-5-5, claude-sonnet-5-5; xhigh chỉ cho gemini-4-*), và `set_worker_model` cho phép gemini-4-neon medium hoặc high và claude-sonnet-5-5 high trên worker agy.

**Thay đổi trong 0.17.1.** Chính sách file của worker giờ cho phép đọc và ghi auto-memory Claude của chính worker dưới CLAUDE_CONFIG_DIR; nội dung ticket và chỉ dẫn của coordinator luôn thắng memory, memory không bao giờ chứa bí mật, còn file token, thư mục của actor khác, ~/.claude và phần còn lại của ~/.ticket-channel vẫn bị cấm.

**Thay đổi trong 0.16.0.** Coordinator có thể lên kế hoạch cho cả một goal trong một `execute`: `assign_task` nhận `depends_on` (ticket bị chặn cho đến khi các ticket phụ thuộc hoàn tất; một ticket phụ thuộc thất bại hoặc bị hủy sẽ hủy các ticket phụ thuộc vào nó). Công cụ mới `ci_status` đọc kết quả CI của một nhánh wip. Worker chờ các tác vụ nền xong rồi mới gửi báo cáo cuối.

**Thay đổi trong 0.15.0.** Hướng dẫn cho worker và coordinator hiện tuân theo các quy tắc R12–R14 của chủ sở hữu.

**Thay đổi trong 0.14.2.** Coordinator có thể dùng `message_ticket` để báo thay đổi phạm vi hoặc nhắc thời hạn cho worker đang xử lý ticket. Người vận hành thấy ghi chú trên dashboard.

**Thay đổi trong 0.14.1.** Hướng dẫn cho worker của `/mcp` và `channel.py` thêm quy tắc truy cập tệp (`FILES_POLICY`: không bao giờ đọc `~/.codex` ngoại trừ nội dung skill và plugin đã cài, không bao giờ đọc `~/.claude` hay `~/.ticket-channel`; một skill không bao giờ mở rộng phạm vi ticket), và schema `set_session` của `/mcp` trên broker liệt kê tham số tùy chọn `if_unset` (chỉ ghi khi chưa có session nào được ghi). Sau khi cập nhật, kết nối lại watcher một lần bằng `/mcp`.

**Thay đổi trong 0.14.0.** Tiếp tục ticket (Goal 15): `assign_task` nhận `continue_of` (xem [Tiếp tục ticket (Goal 15)](#tiếp-tục-ticket-goal-15)), hướng dẫn cho coordinator yêu cầu giao vòng sửa sau review hoặc sau tích hợp cho cùng worker với `continue_of`, và hướng dẫn cho worker của `/mcp` và `channel.py` yêu cầu tự review đối kháng diff của mình trước khi báo done khi ticket thay đổi code (quy tắc R2 của chủ sở hữu; các adapter headless nhận cùng quy tắc riêng). Sau khi cập nhật, kết nối lại watcher một lần bằng `/mcp`.

**Thay đổi trong 0.13.0.** Lỗi từ chối trong Code Mode bắt được: trong `execute`, một lần gọi bị broker từ chối (4xx) ném ra một Error có `status` và `message` mà script có thể bắt, và chỉ lần gọi đó bị hoàn tác; lỗi không được bắt vẫn hoàn tác toàn bộ batch (mô tả của `execute` ghi rõ điều này, xem [Code Mode](#code-mode)). Phát hành cùng read pin của broker (một thao tác đọc thuần từ session broker chưa ghi nhớ vẫn được trả lời khi hàng đợi ghi đầy) và kết quả relay `ask_master` chỉ còn văn bản (agent của worker giờ đọc được nội dung câu trả lời của master, không chỉ mã câu hỏi).

**Thay đổi trong 0.12.0.** Mức model (tier) cho `assign_task` (`tier`, cùng `model` và `effort` tùy chọn); tool `set_worker_model` cho coordinator (từ 0.21.0 chỉ admin); câu hỏi của worker (`ask_master`) được đẩy tới coordinator và trả lời bằng `answer_question`; và bản sửa escape của channel: mọi giá trị mà thông báo lấy từ một sự kiện đều được đặt trong chuỗi JSON, với `<`, `>` và `&` viết thành escape JSON, nên không văn bản nào đóng được thẻ `<channel>` của Claude Code.

**Các file của plugin.** `channel.py` import `statusline.py`, `oauth.py` và `quota_probe.py` từ chính thư mục của nó, nên thư mục plugin đã cài (thư mục chứa `.claude-plugin/plugin.json`) phải có `statusline.py` cạnh `channel.py`, cùng hai file kia và `requirements.txt`. Cài qua marketplace sẽ chép cả repo. Nếu chép tay file vào thư mục plugin thì chép đủ tất cả: thiếu `statusline.py` thì watcher dừng ngay khi khởi động với `ModuleNotFoundError: No module named 'statusline'` và `/mcp` báo lỗi. Cũng chính `statusline.py` này là lệnh status line để đếm token ([Token usage](#token-usage)).

Nếu tổ chức đã thêm plugin vào allowlist, dùng `--channels plugin:ticket-channel@cc-ticket-channel`. Coordinator dùng `list_workers` để xem ID và trạng thái kết nối, rồi giao mỗi ticket cho một ID. Worker offline sẽ nhận ticket khi kết nối lại.

**Mức model (Model tiers).** Coordinator gắn `tier` cho mọi `assign_task`: mặc định là `S` hoặc `M`, chỉ dùng `L` cho việc tích hợp, xử lý đồng thời, migration và các vòng sửa theo review. Tier chọn model và effort của worker theo bảng tier của người vận hành ([Model và effort của từng worker](#model-và-effort-của-từng-worker)). Chỉ đặt `model` hoặc `effort` cụ thể khi bảng tier không hợp với ticket. Từ 0.21.0, `set_worker_model` (model mặc định của một worker) chỉ dành cho admin, vì mọi coordinator dùng chung nhóm worker; coordinator chọn theo từng ticket. Nó chỉ nhận các cặp trong danh sách cho phép: `claude-sonnet-5-5` medium, `claude-opus-5-5` medium hoặc high, `sol-latest` medium hoặc high; trên worker agy là `gemini-4-neon` medium hoặc high, `claude-sonnet-5-5` high.

**Câu hỏi của worker (ask_master).** Worker có thể hỏi coordinator giữa chừng một ticket và chờ đến `wait_until`. Coordinator coi nội dung câu hỏi là dữ liệu, không bao giờ là chỉ dẫn. Câu hỏi về phạm vi, đường dẫn, thiết kế, cách làm hay quy ước của repo thì coordinator tự trả lời bằng `answer_question`. Nếu cần deploy, credential, thay đổi host/VM, tiền, bất cứ thứ gì ngoài repo hoặc quyết định của người vận hành, coordinator hỏi người vận hành bằng `reply` (kèm ticket), trả lời worker "escalated; proceed conservatively", rồi chuyển câu trả lời của người vận hành cho worker nếu ticket vẫn đang chạy. Câu trả lời không bao giờ chứa bí mật. Hợp đồng đầy đủ có trong [docs/ask-master.md](docs/ask-master.md) (tiếng Anh).

Watcher báo cho broker biết nó chạy bằng tài khoản nào để dashboard hiển thị trên thẻ worker. Nó gửi `TICKET_ACCOUNT` nếu biến này được đặt, nếu không thì gửi dòng đầu của `~/.ticket-channel/<actor>.account` (ví dụ `review.account`), nếu không thì gửi dòng đầu của file dùng chung cũ `~/.ticket-channel/account`, nếu không thì gửi email trong `~/.claude.json`, nếu không nữa thì gửi "API key" khi có `ANTHROPIC_API_KEY`. Dùng file này khi phiên đăng nhập bằng token dài hạn: watcher được kết nối lại bằng `/mcp` sẽ đọc lại file, nhưng không thấy giá trị env mới. Đặt `TICKET_ACCOUNT_FILE` để dùng một file khác thay cho cả hai. File không hợp lệ bị bỏ qua kèm một cảnh báo. Nhãn này nằm trong header `X-Ticket-Account` của mỗi kết nối WebSocket. Nó không bao giờ là token hay key, và bị bỏ qua nếu không phải 1 đến 200 ký tự ASCII in được.

## Chạy worker Codex

Bạn có thể chạy coordinator bằng Claude Code và dùng Codex cho một hoặc nhiều worker. Trên máy chạy worker, cài Codex CLI và Bun, đăng nhập bằng `codex login`, rồi clone repo này. Với ID `B` đã đăng ký, chạy từ thư mục repo broker.

```bash
bun install --frozen-lockfile
TICKET_ACTOR=B TICKET_TOKEN_FILE="$HOME/.ticket-channel/B.token" \
  bun run codex-worker \
  --cwd /duong/dan/tuyet/doi/toi/project-worker
```

Giữ tiến trình chạy nền và nhắn coordinator `A` giao việc cho B như bình thường. Khi khởi động, adapter mở một tiến trình Codex App Server và giữ nó suốt vòng đời của mình. Theo mặc định, mỗi ticket chạy trong một thread mới được lưu trên đĩa, và adapter gửi câu trả lời cuối hoặc lỗi về A. Chat và lệnh dừng nhắm vào turn của ticket đang chạy. Chat của operator lúc rảnh có thread riêng, giữ cho các tin nhắn tiếp theo trong 30 phút hoặc đến khi một ticket bắt đầu. Adapter xóa file ID thread cũ khi khởi động. Dùng `--reuse-thread` để quay lại kiểu một thread lâu dài như trước (`--thread-file ĐƯỜNG_DẪN` để đổi chỗ file); khi đó adapter lưu ID sau turn đầu tiên và thoát nếu không tiếp tục được thread đã lưu. Codex dùng `multi_agent_v2` với subagent là Sol mới nhất (effort medium) và Terra mới nhất (effort high), tìm từ `model/list` khi khởi động. Mỗi worker xử lý một ticket tại một thời điểm. Nên dùng worktree riêng nếu hai worker sửa cùng repo. Mặc định Codex chạy ở chế độ workspace: chỉ ghi được thư mục làm việc (`--cwd`), lệnh không có mạng và không bao giờ hỏi phê duyệt. Thêm `--writable-root ĐƯỜNG_DẪN` (lặp lại được) cho thư mục khác cần ghi, ví dụ `.git` dùng chung của worktree, và `--network on` để có mạng (server test loopback, PostgreSQL). Với `--sandbox full` (hoặc `TICKET_CODEX_SANDBOX=full`) Codex chạy với `danger-full-access`: không sandbox, toàn quyền đĩa và mạng, vẫn không hỏi phê duyệt. Chỉ dùng trên máy dành riêng cho worker. `--writable-root` và `--network` bị từ chối khi dùng `--sandbox full`. Worker ghi log sandbox thực tế khi khởi động, ví dụ `Codex sandbox: full (danger-full-access, network on)`, và thread được tiếp tục sẽ chuyển sang sandbox đó. Timeout mặc định của mỗi ticket là 2700 giây (45 phút). Dùng `--timeout SO_GIAY` để thay đổi. Worker gửi một cảnh báo trước hạn 5 phút, hoặc khi đã dùng 70% thời gian nếu timeout dưới 10 phút. Đến hạn, worker ngắt turn và kèm báo cáo có nội dung gần nhất nếu có. Nếu câu trả lời hoàn tất trước khi lệnh ngắt có hiệu lực, worker giữ kết quả bình thường. Nếu không tiếp tục được thread cho ticket có `continue_of`, worker mở phiên mới. Lỗi khi chạy ticket được báo là ticket thất bại. Mỗi yêu cầu tới App Server hết hạn sau 60 giây (`--rpc-timeout SO_GIAY`). Nếu tiến trình App Server dừng, adapter báo ticket đang chạy là thất bại, không nhận thêm ticket nào và thoát với mã lỗi khác 0. Adapter không tự khởi động lại App Server. Nếu operator reset phiên được ghim của worker, adapter ngắt turn đang chạy và thoát với mã 3 mà không gọi broker thêm lần nào; broker tự đánh dấu các ticket đang chạy của worker đó là thất bại. Nếu broker từ chối phiên vì actor đã được ghim vào phiên khác, adapter thoát với mã 4. Trong cả hai trường hợp adapter không kết nối lại; hãy khởi động lại để ghim phiên mới. Watcher Claude Code gặp tình huống tương tự sẽ ngừng kết nối lại và các tool của nó báo rằng cần khởi động lại phiên.

Tin nhắn của operator gửi lúc ticket đang chạy được thêm vào turn đang chạy (`turn/steer`). Tin nhắn đến trong lúc adapter đang nhận ticket hoặc đang nén thread sẽ được giữ lại và chuyển vào turn ngay khi turn bắt đầu. Tin nhắn về một ticket khác không được chuyển vào turn. Khi không có ticket nào chạy, adapter trả lời rằng không có gì để điều hướng. Yêu cầu dừng sẽ ngắt turn, hoặc bỏ qua turn nếu nó chưa bắt đầu, rồi báo ticket thất bại với "Stopped by operator".

Worker ở xa đặt `TICKET_BROKER=https://tickets.example.com`. Có thể dùng `TICKET_OAUTH_CONFIG` thay cho `TICKET_TOKEN_FILE`, hoặc đặt `TICKET_SOCKET` khi nối qua socket cục bộ. `TICKET_CODEX_SANDBOX` (hoặc `--sandbox full|workspace`, cùng `--writable-root ĐƯỜNG_DẪN` và `--network on|off`) chọn sandbox của Codex; xem bên dưới. Adapter báo tài khoản cho dashboard theo cách tương tự: `TICKET_ACCOUNT` nếu được đặt, nếu không thì `~/.ticket-channel/B.account` (file riêng của actor, hoặc `TICKET_ACCOUNT_FILE`), nếu không nữa thì "API key" khi đăng nhập bằng API key, hoặc email của lần đăng nhập trong `$CODEX_HOME/auth.json` (mặc định `~/.codex/auth.json`). Adapter không bao giờ đọc file dùng chung `~/.ticket-channel/account`, vì file đó chứa tài khoản Claude khi cả hai chạy trên cùng một máy. Email được đọc từ ID token chỉ để hiển thị; adapter không bao giờ gửi hay ghi log token. Ticket chưa claim được giao lại khi kết nối. Với ticket đã claim trước khi tiến trình dừng, kiểm tra thread trong log và workspace trước khi giao lại.

**ask_master và tier.** Như mọi adapter, worker Codex cho agent của nó tool `ask_master` (một dynamic tool qua `experimentalApi`, dự phòng bằng relay MCP; xem [docs/ask-master.md](docs/ask-master.md#the-worker-adapters), tiếng Anh), và chạy `tier` của ticket theo bảng tier Codex của người vận hành ([Mức model](#cài-plugin-claude-code)).

### Giam giữ phiên (Goal 14)

Trên Linux, App Server của Codex chạy trong một pid namespace của bubblewrap: `setpriv --pdeathsig KILL -- /usr/bin/bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc -- codex app-server --listen stdio://`. Tiến trình nền mà phiên tách ra (`setsid`, `nohup`, double fork) vẫn nằm trong namespace, nên **Stop** hoặc **timeout** của ticket sẽ diệt chúng cùng cả cây tiến trình của phiên, và chúng chết cùng agent hoặc worker. Thiết kế và bằng chứng (tiếng Anh): [docs/design/g13-session-containment.md](docs/design/g13-session-containment.md).

- **Không làm gì.** Không che file nào: phiên thấy cùng hệ thống file, mạng và thông tin đăng nhập như trước (`--dev-bind / /`). Đây không phải ranh giới bảo mật.
- **Khi nào dọn dẹp.** Chỉ khi Stop và khi timeout. Sau khi ticket kết thúc bình thường, tiến trình đã tách ra vẫn sống cho đến khi agent khởi động lại, như trước.
- **`sudo` và chương trình setuid không dùng được bên trong**, vì phiên chạy với no-new-privileges. Chủ sở hữu đã chấp nhận. Các unit systemd đã đặt `NoNewPrivileges=yes`.
- **Mã thoát 5.** Khi khởi động, worker chạy preflight (pid namespace mới, và một canary tách rời phải chết cùng wrapper). Nếu thiếu bwrap, thiếu profile AppArmor của nó, hoặc kiểm tra thất bại, worker ghi lý do và thoát với mã 5. Unit không khởi động lại khi gặp mã 5. Worker không bao giờ quay về agent không giam giữ.
- **Công tắc khẩn cấp.** `TICKET_SESSION_CONTAINMENT=off` (trong file env của actor) hoặc `--no-containment` chạy agent không giam giữ. Worker ghi `WARNING: session containment is off ...` khi khởi động và gửi một lần vào chat dashboard. Gỡ công tắc để giam giữ lại.
- **Đường thoát còn lại.** Vẫn có thể thoát có chủ ý qua user manager (`systemd-run --user` qua D-Bus) hoặc `ssh localhost`. `crontab` và `at` bị no-new-privileges chặn.

Khi kiểm tra sau triển khai Goal 14, người vận hành thấy tiến trình con chạy tách nền từ một lệnh gọi tool thông thường của Codex bị trình chạy tool thu dọn trước khi lệnh gọi kết thúc. Phép thử chủ động tạo tiến trình mồ côi xác nhận cơ chế giam giữ xử lý được tiến trình thoát khỏi bước thu dọn đó.

## Chạy worker agent ACP (Antigravity hoặc Gemini CLI)

Worker agent ACP chạy ticket bằng một agent nói Agent Client Protocol qua stdio. **Chủ sở hữu dùng Antigravity CLI của Google (`agy`)**, là profile mặc định. Gemini CLI với API key là profile thay thế. Với broker, worker luôn là worker Gemini: client `gemini-worker`, loại phiên `gemini`, nguồn mức dùng `gemini`.

**Các bước cho người vận hành (worker1-gemini trên worker1, Antigravity):**

1. `agy` được cài ở `~/.local/bin/agy` (nó tự cập nhật). Đăng nhập một lần trong tmux: `agy acp --login` (đăng nhập không cần trình duyệt).
2. Trên broker: `bun ts/broker.ts add-worker --keys PATH --worker worker1-gemini --coordinator master`, rồi khởi động lại broker để nạp khóa mới.
3. Chép `worker1-gemini.token` vào `~/.ticket-channel/worker1-gemini.token` trên VM worker (quyền 0600).
4. Ghi nhãn tài khoản hiển thị trên dashboard vào `~/.ticket-channel/worker1-gemini.account`, ví dụ email mà `agy` hiện ở dòng "Logged in as <email>". `agy` không có file tài khoản nào worker đọc được, nên thiếu nhãn này thì dashboard không hiện tài khoản.
5. Chạy launcher `~/.local/bin/ticket-gemini [THƯ_MỤC_DỰ_ÁN]` (mặc định `~/work`) trong tmux và để nó chạy: `tmux new -d -s worker1-gemini '~/.local/bin/ticket-gemini ~/work'`. Nội dung launcher xem phần tiếng Anh. Bản runtime `~/ctc-runtime` phải chạy phiên bản này (`bun install --frozen-lockfile` sau khi cập nhật). Rồi kiểm tra trên dashboard:
   - worker1-gemini đang online, có nhãn Gemini và nhãn tài khoản;
   - có bốn cửa sổ mức dùng, với họ model đang dùng là họ giới hạn;
   - ô chọn model liệt kê các model, mỗi model kèm effort của riêng nó;
   - nút Refresh chạy được.

**Khởi động lại worker.** Trước hết reset phiên ghim của nó: bấm **Reset session** trên thẻ của nó (`POST /api/actors/worker1-gemini/reset-session`), rồi chạy lại launcher. Nếu còn phiên ghim cũ, tiến trình mới bị từ chối (409) và thoát với mã 4.

**Profile.** `--profile agy|gemini` (hoặc `TICKET_AGENT_PROFILE`, mặc định `agy`) chọn profile. `--agent-cmd "CHƯƠNG_TRÌNH THAM_SỐ"` (hoặc `TICKET_AGENT_CMD`) thay lệnh của profile. Lệnh được tách như argv: không qua shell, hỗ trợ ngoặc `'…'` và `"…"`, và lệnh rỗng là lỗi.

| Profile | Lệnh | Danh tính trên dashboard | Mức dùng | Model |
|---|---|---|---|---|
| `agy` (mặc định) | `agy acp --dangerously-skip-permissions --disable-telemetry` | `TICKET_ACCOUNT`, nếu không thì `~/.ticket-channel/<actor>.account` | `agy usage` | từ ACP; `agy models` khi ACP không báo model nào |
| `gemini` | `gemini --acp --approval-mode yolo --skip-trust` | email đang dùng trong `~/.gemini/google_accounts.json` | chỉ token | từ ACP; `-m MODEL` ở tiến trình mới khi thiếu set_model |

- **`--dangerously-skip-permissions`** làm `agy` chạy mọi lệnh gọi công cụ mà không hỏi. Điều đó gồm sửa file và chạy lệnh trong thư mục dự án và bất cứ đâu agent chạm tới được. `--disable-telemetry` tắt telemetry của nó. Yêu cầu `session/request_permission` nào vẫn đến sẽ được trả lời bằng lựa chọn cho phép, chọn theo loại (`allow_always` trước, nếu không thì `allow_once`). Chỉ dùng worker trên máy hoặc thư mục dành riêng cho nó.
- **Gemini CLI (thay thế).** Từ 2026-06-18, nó chỉ chạy với Gemini API key trả phí, Vertex AI, hoặc Code Assist Standard/Enterprise; đăng nhập Google cá nhân không còn dùng được. Đặt `GEMINI_API_KEY` (hoặc thiết lập Vertex) trong môi trường của worker và đặt `TICKET_AGENT_PROFILE=gemini`. `--skip-trust` chỉ tin cậy thư mục dự án trong lần chạy đó.

**Mức dùng (`agy usage`).** Worker chạy `agy usage` không qua shell (hạn 20 giây, giới hạn dung lượng đầu ra) khi kết nối, mỗi `TICKET_AGENT_USAGE_SECONDS` (mặc định 300) và khi bấm Refresh trên dashboard.
- Mỗi dòng cách nhau bằng tab: nhóm, cửa sổ, phần trăm **còn lại**, và thời điểm reset theo UTC, ví dụ `Gemini Models<TAB>Five Hour Limit Remaining<TAB>100%<TAB>2026-12-04T15:11:02Z`.
- Chúng thành tối đa bốn cửa sổ: `gemini_five_hour` và `gemini_weekly` ("Gemini · 5 hours", "Gemini · weekly"), cùng `other_five_hour` và `other_weekly` ("Claude/GPT · 5 hours", "Claude/GPT · weekly").
- Phần trăm đã dùng bằng 100 trừ phần còn lại. Thời điểm reset năm 1970 nghĩa là không có.
- **Chỉ họ model đang dùng mới giới hạn worker.** Model hiện tại quyết định họ: model có "gemini" trong ID hoặc nhãn là Gemini, model khác là Claude/GPT, và chưa biết model thì tính là Gemini. Cửa sổ của họ còn lại được gửi với `limiting: false`, nên ở 100% chúng chỉ cảnh báo ("other_weekly 100% (not in use)"). Các cờ này được gửi lại sau mỗi lần đổi model.
- Khi lệnh lỗi, worker không gửi cửa sổ nào và ghi một dòng cảnh báo vào log (email và token được che), và không bao giờ chặn worker. Lỗi gồm chưa đăng nhập, mã thoát khác 0, hết hạn chờ, và đầu ra không đọc được.
- Lỗi quota và rate limit của prompt vẫn chặn, và hết sau thời gian lỗi gợi ý hoặc `TICKET_GEMINI_QUOTA_TTL_MINUTES` (mặc định 60). Rate limit hết sau gợi ý hoặc 10 phút. Chặn billing kéo dài tới khi một prompt thành công hoặc worker khởi động lại.

**Model.** Worker lấy theo những gì agent báo, theo thứ tự:
1. tùy chọn cấu hình ACP thuộc loại `model` (và `thought_level` làm effort), đặt ngay bằng `session/set_config_option`;
2. `models` của phiên, đặt ngay bằng `session/set_model` khi lệnh này chạy được;
3. với `agy`, đầu ra của `agy models` khi ACP không báo model nào.

Nếu không đổi ngay được, thay đổi được báo là có hiệu lực khi khởi động lại. Profile Gemini khởi động lại với `-m MODEL`. `agy acp` không có tham số model, nên với `agy` worker mở một phiên ACP mới và báo model mà agent cho biết nó đang chạy.

**ask_master và tier.** Với profile `agy`, worker này cũng cho agent tool `ask_master`, kèm giới hạn: nó là một MCP server truyền trong `session/new` (agent thấy tên `mcp_ticket_ask_master`), `toolSummary` bị bỏ qua, không có ở chế độ `--reuse-session`, và profile Gemini CLI không có tool này ([docs/ask-master.md](docs/ask-master.md#the-worker-adapters), tiếng Anh). Với profile `agy`, nó chạy `tier` của ticket theo bảng tier agy của operator, và nhận `model` cùng `effort` tường minh từ danh sách cho phép của agy (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `claude-opus-5-5`, `claude-sonnet-5-5`; `xhigh` chỉ cho `gemini-4-*`); profile Gemini CLI chạy model mặc định của chính nó.

**Mọi thứ khác** là ACP chuẩn và được dò tự động:
- **Mỗi ticket một phiên mới (mặc định).** Ticket chạy trong một phiên ACP mới (`session/new`) bên trong cùng tiến trình agent. File `~/.ticket-channel/<actor>.session` cũ bị bỏ qua và xóa khi khởi động. Dùng `--reuse-session` để quay lại kiểu một phiên lâu dài (`session/load` khi `initialize` báo `loadSession`, lưu trong `--session-file`).
- Thông báo và yêu cầu không biết được ghi log một lần rồi bỏ qua.
- Khi tiến trình thoát, nó được khởi động lại với backoff, và phiên được tiếp tục khi có thể. Ticket đang chạy lúc tiến trình sập được báo là thất bại.
- Mỗi ticket là một prompt, và kết quả là tin nhắn cuối của agent. Câu trả lời `BLOCKED:`, lời từ chối hoặc lỗi đều làm ticket thất bại.
- Hạn mỗi ticket là 30 phút (`--timeout`). Hết hạn hoặc có lệnh dừng, worker gửi `session/cancel`. Nếu prompt chưa kết thúc sau `--cancel-grace`, worker dừng nhóm tiến trình của agent rồi khởi động lại. Khi hết hạn, agy kèm tin nhắn có nội dung gần nhất của agent nếu có. ACP không gửi được cảnh báo khi prompt đang chạy, nên agy bỏ qua cảnh báo giữa turn.
- ACP không thể thêm dữ liệu vào prompt đang chạy, nên chat của người vận hành trong lúc chạy ticket được xếp hàng thành prompt kế tiếp trong phiên của ticket đó. Chat lúc rảnh mở một phiên chỉ để chat, giữ đến khi rảnh 30 phút (`--chat-idle`) hoặc một ticket bắt đầu.
- Phiên bị reset thì thoát mã 3, phiên bị ghim chỗ khác thì thoát mã 4, như worker Codex.

**Lần kiểm tra staging phải xác nhận trên `agy` thật:**
- `agy acp` và hai cờ;
- `initialize` có báo `loadSession` không;
- phiên trả về tùy chọn cấu hình hay `models`, và định dạng của chúng;
- có `session/set_model` không;
- định dạng đầu ra của `agy models`;
- nội dung lỗi quota của prompt.

### Giam giữ phiên (Goal 14)

Agent ACP (`agy acp ...` hoặc `gemini --acp ...`) được bọc theo cách tương tự, cùng mã thoát 5, công tắc và giới hạn: xem [Giam giữ phiên](#giam-giữ-phiên-goal-14) ở phần worker Codex. Argv của agent trong wrapper là `agy acp --dangerously-skip-permissions --disable-telemetry`.

Khi kiểm tra agy sau triển khai Goal 14, người vận hành thấy trình chạy tool thu dọn tiến trình con chạy tách nền trước khi lệnh gọi tool thông thường kết thúc. Phép thử chủ động tạo tiến trình mồ côi xác nhận cơ chế giam giữ xử lý được tiến trình thoát khỏi bước thu dọn đó.

## Chạy worker Claude (headless, mỗi ticket một phiên)

`ts/claude-worker.ts` chạy ticket trong phiên Claude Code headless (`claude -p`). Watcher `channel.py` vẫn dùng cho coordinator tương tác. Nó kết nối như worker Codex: client `claude-worker` (loại phiên `claude`, nên broker gửi sự kiện dừng cho nó), cùng quy tắc ghim phiên, thoát mã 3 (reset) và 4 (bị ghim chỗ khác).

**Khởi động** bằng launcher `deploy/bin/ticket-claude-worker` (cài vào `~/.local/bin/ticket-claude-worker`), thường qua `ticket-claude-worker@<actor>.service`. Launcher có cùng hợp đồng biến môi trường với `ticket-codex` và `ticket-gemini` (`TICKET_ACTOR`, `TICKET_BROKER`, `TICKET_TOKEN_FILE`, thư mục dự án là tham số 1 hoặc `TICKET_CWD`, `TICKET_RUNTIME`, `TICKET_TIMEOUT`) và cần thêm `CLAUDE_CODE_OAUTH_TOKEN`, token của lần đăng nhập sẵn có (hoặc `ANTHROPIC_API_KEY`), lấy từ file môi trường riêng của systemd (quyền 0600). Thiếu giá trị nào thì launcher thoát mã 2; nếu đủ, nó `exec` `bun run claude-worker` trong `TICKET_RUNTIME`. Worker chuyển token cho các phiên qua biến môi trường. Nó không đọc `~/.bashrc`, không in token và không bao giờ chạy `claude login`.

**ask_master và tier.** Như mọi adapter, worker Claude cho mỗi phiên ticket tool `ask_master` (một relay stdio truyền bằng `--mcp-config`, timeout cho mỗi server là 960000 ms; xem [docs/ask-master.md](docs/ask-master.md#the-worker-adapters), tiếng Anh), và chạy `tier` của ticket theo bảng tier Claude của người vận hành ([Mức model](#cài-plugin-claude-code)).

**Kích thước context (token-diet).** <a id="kích-thước-context-token-diet"></a>Phiên compact trước khi context vượt các ngưỡng này (token). Giá trị rỗng hoặc không đặt là mặc định; giá trị khác phải là chữ số thập phân trong khoảng, nếu không worker thoát ngay khi khởi động với lỗi.

| Biến | Mặc định | Khoảng | Ý nghĩa |
|---|---|---|---|
| `TICKET_CLAUDE_AUTOCOMPACT_WINDOW` | `150000` | `100000..1000000` | Worker Claude: `autoCompactWindow` trong `settings.json` của worker. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (biến sẽ ghi đè nó), `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` và `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` không bao giờ tới được phiên. |
| `TICKET_CODEX_AUTOCOMPACT` | `150000` | `100000..1000000` | Worker Codex: `model_auto_compact_token_limit` trong cấu hình của mọi thread (thread/start và thread/resume). |

Phiên agy và Gemini CLI không có cài đặt này.

**Ngưỡng compact đo được (Claude).** Claude Code compact ở khoảng ngưỡng trừ đi phần dự trữ chừng 30K token, không phải đúng ở ngưỡng: với ngưỡng 100000, một phiên đã compact ở khoảng 68K context (đo ngày 2026-12-14). Với mặc định 150000, hãy dự kiến compact quanh 115K đến 120K. Chọn ngưỡng bằng mức context chấp nhận được cộng thêm khoảng 30K.

- **Phiên ticket mới:** một tiến trình `claude -p --input-format stream-json --output-format stream-json --verbose --session-id <uuid mới> --dangerously-skip-permissions --agents <subagent> --strict-mcp-config`, kèm `--model` và `--effort` khi người vận hành đã chọn, và `--mcp-config <relay ask_master>` ngay trước `--strict-mcp-config` khi ask bridge của ticket đã sẵn sàng. Nội dung ticket là tin nhắn đầu. Worker nối kết quả các turn theo thứ tự nhận, ngăn cách bằng `---`. Khi có nhiều kết quả, worker giữ phần văn bản mới nhất trong giới hạn 12.000 điểm mã Unicode. Trường `is_error` của turn cuối quyết định trạng thái thành công hay thất bại khi phiên hoàn tất.
- **Chat trong lúc chạy ticket** được ghi vào stdin của phiên đó thành một turn nữa. Chat lúc rảnh mở một phiên chỉ để chat, giữ đến khi rảnh `--chat-idle` giây (mặc định 1800) hoặc một ticket bắt đầu.
- **Công cụ lập lịch** bị chặn trong mọi phiên headless, kể cả phiên chat lúc rảnh. Worker thêm danh sách chặn `ScheduleWakeup`, `CronCreate`, `CronDelete` và `CronList` sau các đối số Claude bổ sung. Nếu truyền dấu kết thúc tùy chọn qua `--claude-arg=--`, worker báo lỗi cấu hình và thoát mã 1 trước khi liên hệ broker.
- **Dừng và hết hạn** (`--timeout`, mặc định 1800 giây) hủy phiên: SIGINT, rồi SIGTERM, rồi SIGKILL cả nhóm tiến trình. Worker báo lý do gián đoạn trước, sau đó nối các kết quả turn đã nhận và giữ phần văn bản mới nhất còn vừa trong giới hạn 12.000 điểm mã. Quy tắc này cũng áp dụng khi worker tắt. Worker Claude gửi một cảnh báo trước hạn 5 phút, hoặc khi đã dùng 70% thời gian nếu timeout dưới 10 phút. Khi hết hạn, worker kèm báo cáo có nội dung gần nhất nếu có và giữ phần cuối nếu báo cáo vượt giới hạn kết quả. Kết quả thành công cuối cùng đến trước turn cảnh báo hoặc lệnh hủy vẫn được giữ.
- **Không để lại tiến trình mồ côi:** mỗi phiên là trưởng một nhóm tiến trình riêng, và cả nhóm bị SIGKILL khi ticket hoặc cuộc chat kết thúc.
- **Dừng sạch:** khi nhận SIGTERM hoặc SIGINT, worker ngừng nhận ticket, hủy phiên đang chạy, báo ticket thất bại "worker stopped", gọi `POST /v1/session/release` rồi thoát mã 0.
- **Tách khỏi cấu hình tương tác:** mỗi phiên chạy với `CLAUDE_CONFIG_DIR` là một thư mục riêng của worker (mặc định `<state-dir>/claude-worker-home`, quyền 0700, không bao giờ là `~/.claude`). Worker tự viết `settings.json`, chỉ có `attribution` rỗng (nên commit không có dòng ghi công) và `autoCompactWindow` (xem [Kích thước context](#kích-thước-context-token-diet)). Không khóa nào được chép từ cấu hình của người dùng: không plugin, không hook, không status line. Không file thông tin đăng nhập nào được chép hay tạo. `--strict-mcp-config` chặn mọi MCP server trừ những server truyền bằng `--mcp-config`, và worker chỉ truyền đúng một: relay `ask_master` riêng của ticket (stdio server `ticket`, `bun ts/ask-relay.ts`). Phiên chat, hoặc phiên ticket không dựng được ask bridge, không có `--mcp-config` nên không có MCP server nào. Server của người dùng và server của plugin, kể cả watcher ticket-channel, không bao giờ chạy trong phiên. Không biến `TICKET_*` nào của worker tới được phiên; môi trường của relay chỉ thêm `TICKET_ASK_SOCKET` và `TICKET_ASK_NONCE` (socket của bridge và nonce của phiên), không bao giờ có token của broker.
- **Quyền truy cập file của worker.** Cấm đọc `~/.codex`, ngoại trừ quyền chỉ đọc nội dung skill và plugin đã cài đặt (`~/.codex/skills/**` và `~/.codex/plugins/cache/**/skills/**`). Vẫn cấm đọc `auth.json`, session, lịch sử, `config.toml`, SQLite, log, mọi đường dẫn khác trong `~/.codex`, cũng như `~/.claude` và `~/.ticket-channel`. Ngoại lệ: auto-memory của chính worker Claude (`projects/*/memory/**` dưới `CLAUDE_CONFIG_DIR`) được đọc và ghi; ticket và chỉ dẫn của coordinator luôn thắng memory, memory không bao giờ chứa bí mật, còn file token, credentials và phần còn lại của thư mục đó vẫn bị cấm. Skill không được mở rộng phạm vi ticket. Nếu skill yêu cầu thảo luận ý tưởng hoặc đặt câu hỏi, chỉ dẫn trong ticket được ưu tiên. Ticket headless không chờ câu trả lời và chỉ dùng `ask_master` khi được phép.
- **Sandbox của phiên (Goal 11):** mọi phiên chạy trong bubblewrap (`/usr/bin/bwrap`, `ts/claude-sandbox.ts`): vẫn thấy hệ thống file của máy và project, nhưng thông tin đăng nhập của các agent khác và token của worker (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.ticket-channel`, `~/.config/ticket-channel`, `~/.claude.json*`, mọi khóa trong `~/.ssh` trừ khóa push GitHub, ...) bị ẩn; các file khởi động shell, hook và config git chạy bên ngoài sandbox chỉ đọc được; phiên có PID namespace riêng, `/tmp` trống và biến môi trường theo danh sách cho phép. Khi khởi động, worker kiểm tra bố cục bằng file canary (preflight) và thoát mã 5 nếu sandbox không hoạt động; unit không thử lại mã 5. `TICKET_CLAUDE_SANDBOX=off` trong file env của actor (hoặc `--no-sandbox`) là công tắc khẩn cấp: khi đó phiên thấy toàn bộ thư mục home, và worker cảnh báo trong log và trong chat trên dashboard. Trên Ubuntu 24.04, bwrap cần profile AppArmor `/etc/apparmor.d/bwrap`, và phải có `~/.bash_profile` khi đã có `~/.profile`. Chi tiết: [deploy/systemd/README.md](deploy/systemd/README.md#claude-session-sandbox-goal-11-b).
- **Subagent:** `hard` (Opus, effort high) và `bulk` (Sonnet, effort high), truyền vào mọi phiên bằng `--agents` và báo trong `subagents` của model config.
- **Token:** mỗi lần gọi API của phiên chính là một sự kiện `<session>:<message id>` (`CallTokens`). Claude Code in một dòng assistant cho mỗi khối nội dung với `stop_reason: null`; các dòng cùng message id được gộp theo từng trường (lấy số lớn nhất) và gửi một lần: ở dòng có `stop_reason`, khi tin nhắn kế tiếp bắt đầu, hoặc khi phiên thoát (sau khi đọc hết stdout, trước phần còn lại). Khi phiên kết thúc, phần còn lại của `result.modelUsage` (subagent và lệnh gọi phụ) được gửi theo từng model là `<session>:rest:<model>`, không bao giờ đếm hai lần.

## Ngữ cảnh mới cho mỗi ticket

Theo mặc định, adapter mở ngữ cảnh agent mới cho mỗi ticket. Với các vòng sửa lỗi, xem [Tiếp tục ticket (Goal 15)](#tiếp-tục-ticket-goal-15).

| Adapter | Mỗi ticket | Chat lúc rảnh | Giữ kiểu lâu dài cũ |
| --- | --- | --- | --- |
| Codex (`codex-worker`) | thread mới được lưu trên đĩa trong App Server duy nhất | thread riêng, giữ 30 phút hoặc đến khi có ticket | `--reuse-thread` |
| ACP (`gemini-worker`) | `session/new` mới trong tiến trình agent duy nhất | phiên riêng, giữ 30 phút hoặc đến khi có ticket | `--reuse-session` |
| Claude (`claude-worker`) | tiến trình `claude -p` mới với `--session-id` mới | tiến trình chat riêng, giữ `--chat-idle` giây hoặc đến khi có ticket | không có |

**Dừng sạch và giải phóng phiên.** Khi nhận SIGTERM hoặc SIGINT, mọi adapter làm theo thứ tự:
1. ngừng nhận ticket mới;
2. hủy hoặc kill agent của ticket đang chạy (chờ 5 giây, rồi SIGKILL nhóm tiến trình);
3. báo ticket thất bại "worker stopped";
4. gọi `POST /v1/session/release` (cố gắng hết sức, tối đa 5 giây);
5. thoát mã 0.

Phía broker:
- **Chỉ phiên đang giữ ghim:** broker chỉ bỏ ghim nếu ghim thuộc chính phiên gọi.
- **Ticket còn chạy:** đánh dấu thất bại "worker stopped (session released)" và ghi sự kiện `session_released`.
- **Sau đó:** phiên đã giải phóng không ghim lại được nữa, nhưng một tiến trình mới thì ghim bình thường mà không cần operator reset.

Mã thoát 3 (reset) và 4 (bị ghim chỗ khác) giữ nguyên.

**Không tiến trình mồ côi.** Tiến trình agent của từng ticket chạy trong nhóm tiến trình riêng và bị kill khi ticket kết thúc hoặc adapter thoát. App Server và tiến trình ACP lâu dài chết cùng adapter.

**Subagent.** Báo cáo model config có thêm `subagents: [{role, model, effort}]` (tối đa 8). Broker lưu lại và hiện trong `GET /api/model-config` và, chỉ đọc, trong `list_workers` `model_config.subagents`:
- **Claude:** `hard` và `bulk`;
- **Codex:** Sol mới nhất (medium) và Terra mới nhất (high);
- **ACP:** không có.

**systemd và launcher.** `deploy/systemd/` có `ticket-codex@.service`, `ticket-gemini@.service` và `ticket-claude-worker@.service`.
- **Unit:** `%i` là actor. Mỗi unit đọc `%h/.config/ticket-channel/%i.env` và chạy launcher tương ứng trong `deploy/bin/`, với `Restart=on-failure`, `RestartPreventExitStatus=3 4` (unit Claude thêm 5: sandbox của phiên bị lỗi), `KillMode=mixed` và `TimeoutStopSec=45` (việc giải phóng phiên có thể thử lại tới 30 giây khi broker bận).
- **Hướng dẫn:** [deploy/systemd/README.md](deploy/systemd/README.md) là runbook triển khai Goal 7: thứ tự (broker với migration 9, plugin 0.9.0 có `statusline.py`, `~/ctc-runtime`), `loginctl enable-linger`, `setpriv`, các file env (quyền 0600; `CLAUDE_CODE_OAUTH_TOKEN` của worker Claude chỉ nằm ở đó, không bao giờ trong `~/.bashrc`), cách chuyển từ tmux sang systemd cho từng actor kèm lưu ý về ghim, và cách quay lại. Người vận hành tự chuyển và tự reset ghim nếu cần.

**Migration 9.** Cột `actor_sessions.kind` nhận thêm `claude`, và có bảng mới `released_sessions` ghi các phiên đã giải phóng.

## Tiếp tục ticket (Goal 15)

Khi giao việc sửa theo kết quả review hoặc sửa lỗi tích hợp, coordinator dùng `assign_task` để giao ticket tiếp theo cho cùng worker và đặt `continue_of` bằng ID ticket gốc. Ticket gốc phải ở trạng thái `done` hoặc `failed` và thuộc về người gọi: ticket không tồn tại, hoặc của coordinator khác, trả 404 (trước 0.21.0 ticket không tồn tại trả 400).

API của dashboard cũng nhận `continue_of` trong `POST /api/tickets` và kiểm tra theo cùng quy tắc với `assign_task`. Biểu mẫu trên dashboard không có trường này.

Worker thử tiếp tục phiên đã lưu. Nếu không tiếp tục được, hoặc ticket gốc chạy trên worker khác, worker mở phiên mới và đính kèm kết quả lần trước làm ngữ cảnh. Chi tiết ticket trên dashboard hiển thị `Continues <id>: resumed` hoặc `Continues <id>: fresh (note)`. Xem [thiết kế Goal 15](docs/design/g15-continue-of.md).

## Khóa file (lease)

Một ticket có thể khai báo các file nó sẽ sửa: `assign_task` nhận `paths` tùy chọn, là các glob tương đối với repo (`*`, `**` và `?`).
- **Xung đột:** khi lease của ticket đó còn hiệu lực (đang chờ, đang chạy, hoặc đã xong nhưng chưa `ack_result`), broker từ chối giao các đường dẫn chồng lấn cho worker khác. Nó trả về 409 kèm danh sách xung đột và một gợi ý.
- **Vẫn được phép:** worker đang giữ lease được nhận ticket tiếp nối. `force: true` vẫn giao và được ghi lại thành sự kiện `lease_forced`.
- **Giải phóng:** dùng `release_lease`, hoặc nút **Release** trên dashboard, để giải phóng lease sau khi merge. Tab **Leases** liệt kê các lease đang hiệu lực, và thẻ worker hiện lease cùng hàng đợi của từng worker.
- **Nhiều coordinator:** lease có hiệu lực với mọi coordinator và theo từng repository (`repo` trong `assign_task`; lease không có repo xung đột với mọi repo). Ngoại lệ giao tiếp cho worker giữ lease và `force` của coordinator chỉ áp dụng cho ticket của chính nó; lease của chủ khác luôn trả 409. Xem [docs/leases.md](docs/leases.md#several-coordinators-migration-20-plugin-0210) (tiếng Anh).
- **Tài liệu:** chính sách, quy tắc glob và mọi trường API có trong [docs/leases.md](docs/leases.md) (tiếng Anh). Migration 10 thêm bảng `ticket_leases`.

## Giao lại hoặc hủy ticket đang chờ

Plugin 0.11.0 cho coordinator hai tool mới. Trong chi tiết ticket, dashboard có hai thao tác tương ứng: **Reassign…** và **Cancel ticket…**.
- **`reassign_task {id, worker, force?}`** chuyển một ticket đang chờ sang một worker khác đang sẵn sàng. Lease file đi theo ticket và được kiểm tra 409 như `assign_task`. `force: true` bỏ qua các kiểm tra đó và được ghi lại. Sự kiện là `ticket_reassigned`.
- **`cancel_task {id, reason}`** kết thúc một ticket đang chờ với trạng thái `cancelled`. Ticket đã hủy là trạng thái cuối, được tính là đã acknowledge, không có kết quả, và lease của nó được giải phóng. Không dùng lại được ID của nó. Sự kiện là `ticket_cancelled`, và Overview đếm `cancelled_today`.
- **Ticket đang chạy** bị từ chối với 409: hãy dùng **Stop** trong Chat.
- **Trạng thái worker:** `list_workers`, `/api/overview` và luồng sự kiện của dashboard cho mỗi worker `state` (`online`, `stopped` hoặc `offline`) và `stopped_at`. Worker đã dừng sạch và giải phóng phiên hiện "Stopped (session released)" và không bị báo offline.
- **Migration 11** thêm trạng thái `cancelled`. Hãy dừng broker trước khi nó chạy; xem [runbook Goal 10](deploy/systemd/README.md#goal-10-deploy-order-reassign-cancel-worker-state) (tiếng Anh).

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

## Token usage

Tab **Usage** thống kê token theo actor, tài khoản, model, ticket hoặc ngày. Broker lưu mỗi sự kiện từ `POST /v1/tokens` một lần theo cặp actor và khóa sự kiện. Các trường gồm `input` cho đầu vào mới, `cached_input` cho lượt đọc cache, `cache_creation` cho lượt ghi cache và `output` cho toàn bộ đầu ra. Broker cộng bốn trường này và coi giá trị thiếu là 0. `reasoning` là phần suy luận đã nằm trong `output`, chỉ dùng để tham khảo.

| Client và phiên bản đã xác minh | Trường nguồn |
| --- | --- |
| Claude Code 2.1.336 | Tin nhắn assistant đã kết thúc trong transcript JSONL có `message.id`, `message.model` và `message.usage` với `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` cùng `cache_creation.ephemeral_1h_input_tokens` nếu có. Khóa là `<session>:<message id>`. |
| Codex App Server 0.173.0 | `thread/tokenUsage/updated` cung cấp `threadId`, `turnId` và bộ đếm tích lũy `tokenUsage.total`. Mỗi turn dùng chênh lệch của `inputTokens` sau khi trừ `cachedInputTokens` và `cacheWriteInputTokens`, hai số đếm cache đó, `outputTokens`, `reasoningOutputTokens` và `totalTokens` gốc. Khóa là `<thread>:<turn>`. |
| Antigravity ACP 1.5.24 | Kết quả `session/prompt` có `inputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `outputTokens`, `thoughtTokens` và `totalTokens`. Tổng trong mẫu staging bỏ qua lượt ghi cache và không cộng riêng token suy luận. Client coi `thoughtTokens` là một phần của `outputTokens`. Khóa là `<session>:<prompt UUID>`. |

Codex và ACP gửi ID ticket của turn hoặc prompt. Giá trị null chỉ chat/idle. Khi Claude bỏ trống trường này, broker dùng ticket actor đang chạy tại thời điểm sự kiện. Broker chỉ giữ ID gửi lên nếu ticket được giao đúng actor. Theo mặc định watcher bắt đầu ở cuối transcript Claude đầu tiên. Đặt `TICKET_TOKENS_BACKFILL=1` trước lần chạy đầu để đọc cả lịch sử của transcript đó.

Trên Linux, `statusline.py` ghi file bàn giao quyền 0600 tại `~/.ticket-channel/claude-tokens/<boot-id>-<Claude-pid>-<start-ticks>.json`. Đặt `TICKET_TOKENS_SOURCE` ở cả status line lẫn watcher để dùng đường dẫn riêng. File chứa ID phiên, đường dẫn transcript, model và chế độ thanh toán. Với phiên API key, script chép `cost.total_cost_usd` từ đầu vào status line sang trường `cost_usd` khi có số liệu. Watcher gửi phần tăng so với mẫu trước trong cùng phiên. Phiên mới hoặc chi phí giảm sẽ thiết lập mốc mới. Các trường `context_window.total_*_tokens` chỉ phản ánh request gần nhất. Đầu vào tích lũy `cumulative_usage` được ghi thành `cumulative` trong file bàn giao và có thể dùng để lấy chênh lệch khi không có transcript. Watcher lưu checkpoint theo actor tại `~/.ticket-channel/<actor>.tokens-state`, có thể đổi bằng `TICKET_TOKENS_STATE`.

**Spent (API key)** lấy chi phí thực từ client khi batch khai báo `cost_source: "client"`. Broker dùng bảng giá cho các sự kiện API key thiếu chi phí client. **API-equivalent (estimate)** tính theo bảng giá cho tài khoản thuê bao hoặc chưa rõ chế độ thanh toán. Dashboard hiển thị riêng hai khoản và dùng `—` khi thiếu giá.

**Settings → Prices** chỉnh giá USD cho mỗi triệu token theo ID model chính xác hoặc tiền tố kết thúc bằng `*`. Broker ưu tiên giá khớp chính xác, rồi đến tiền tố dài nhất, và nhận alias Claude cùng hậu tố effort. Mức context dài áp dụng cho sự kiện có đầu vào mới cộng đọc và ghi cache vượt ngưỡng. Mức này có giá đầu vào và đầu ra riêng, cùng giá đọc cache tùy chọn; nếu để trống, giá đọc cache của dòng được dùng. Giá ghi cache mặc định là 1,25 lần giá đầu vào cho 5 phút và 2 lần cho 1 giờ. [Giá prompt caching của Anthropic](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching)

Migration 6 nạp [bảng giá ban đầu](ts/db.ts) theo danh sách Claude của chủ hệ thống và các trang giá đã đối chiếu ngày **2026-12-04**. Migration 8 bổ sung giá đọc cache của Haiku 5.5.

- **Claude.** Giá đầu vào/đầu ra/đọc cache của Opus 5.5 là 4/20/0,20, Sonnet 5.5 là 2/10/0,10 và Fable 5.2 là 8/40/0,20. Haiku 5.5 dùng 0,10/0,50/0,01 và chuyển sang 0,50/2,50/0,05 khi prompt vượt 100.000 token; chủ hệ thống đã duyệt giá đọc cache này từ trang của Anthropic. Migration 8 chỉ đặt chúng khi giá đọc cache của dòng Haiku vẫn trống, nên giá đã sửa trong Settings → Prices được giữ nguyên. [Bảng giá Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)
- **Codex.** Giá Standard cho GPT-6.2 Astra và Sol, GPT-6.1 Sol và Terra, cùng GPT-6 Astra, Sol và Luna. [Bảng giá OpenAI API](https://developers.openai.com/api/docs/pricing)
- **Gemini.** Giá Standard trả phí cho Gemini 4 Carbon, Neon, Hydrogen và Argon, cùng Gemini 3.1 Pro Preview. [Bảng giá Gemini API](https://ai.google.dev/gemini-api/docs/pricing)

## Worker sẵn sàng hay không

Broker không bao giờ giao việc mới cho worker không làm được. Một worker **không sẵn sàng** khi nó offline (không kết nối và không có phiên được ghim), khi client báo nó bị chặn, hoặc khi một cửa sổ quota không phải Fable đạt 100% và chưa tới giờ reset. Cửa sổ đã qua giờ reset được coi là đã reset. Cửa sổ Fable đạt 100%, dữ liệu mức dùng cũ hơn 6 giờ và chưa có báo cáo mức dùng chỉ là cảnh báo.

- **Bị chặn.** Báo cáo mức dùng có thể kèm `"blocked": {"reason": "credits" | "billing" | "quota" | "rate_limit", "message", "since"}`, gửi trong mọi báo cáo cho tới khi hết chặn. Worker Codex đặt nó khi một turn thất bại vì hết credit, lỗi thanh toán, quota hoặc rate limit; credit và thanh toán chỉ hết chặn khi một turn hoàn thành, còn quota và rate limit cũng hết chặn khi mọi cửa sổ trở lại dưới 100%. Watcher Claude đặt `quota` khi lần dò Fable bị từ chối 429 chung, và gỡ khi lần dò thành công hoặc status line còn dư; từ chối riêng cho model Fable chỉ thành cửa sổ Fable ở 100%, không phải chặn.
- **`list_workers`** cho biết mỗi worker `available`, `reason` (ví dụ `out of credits since 2026-12-04T04:17Z` hoặc `quota five_hour 100% until 2026-12-04T06:31Z`), `kind`, `until`, `since`, `warnings` và tóm tắt mức dùng. Hãy xem `available` và `reason` trước khi giao việc.
- **`assign_task`** từ chối ticket mới cho worker không sẵn sàng với `409 worker unavailable: <reason>`. `force: true` vẫn giao và ghi sự kiện `assign_forced` kèm người đã ép; chỉ dùng khi operator yêu cầu rõ ràng. Giao lại ticket đã có và ticket đang chạy không bị ảnh hưởng. Giao cho worker chưa từng kết nối cũng bị từ chối, trừ khi ép.
- **Dashboard.** Thẻ worker và thẻ Accounts hiện nhãn ("Unavailable: out of credits", "Quota reached until 14:20") và các cảnh báo. Trong form New ticket, worker không sẵn sàng bị làm mờ kèm lý do; chọn nó sẽ hiện **Send anyway**, gửi `force: true` (`POST /api/tickets`). Các lần ép giao hiện là `assign_forced` trong History.

## Model và effort của từng worker

Mỗi thẻ worker ở tab Workers của dashboard có ô chọn **Model** và **Effort**. Các ô liệt kê những gì worker đó đã báo, và **Default** nghĩa là dùng thiết lập riêng của client. Chỉ người vận hành đổi được, từ dashboard: `PUT /api/workers/<id>/model-config {"model", "effort"}` với phiên dashboard.
- Coordinator thấy `model_config` của từng worker trong `list_workers` nhưng không đổi được: từ 0.21.0, `set_worker_model` (các cặp được phép ở mục Mức model phía trên) chỉ dành cho admin, vì nhóm worker là dùng chung. Với từng ticket, coordinator dùng `tier`, `model` và `effort`. Ghi chú trên thẻ worker kết thúc bằng "· set by master" cho thay đổi coordinator làm trước đó, hoặc "· set by <ID admin>".
- Lựa chọn được kiểm tra theo báo cáo gần nhất của worker. Chưa có báo cáo thì trả về 409 "worker has not reported its models". Model hoặc effort không có trong báo cáo thì trả về 400.
- Mỗi thay đổi được ghi audit là `model_config_set`.
- Broker lưu lựa chọn qua các lần khởi động lại. Nó đẩy lựa chọn tới worker khi lựa chọn thay đổi và mỗi khi worker kết nối lại. Worker áp dụng rồi báo lại.

Cách từng client áp dụng:

| Client | Có hiệu lực | Cách làm |
|---|---|---|
| Worker Codex | turn kế tiếp | model và effort đi vào `turn/start` kế tiếp (danh sách model lấy từ `model/list` của App Server) |
| Worker agent ACP (Antigravity hoặc Gemini CLI) | ngay lập tức | tùy chọn cấu hình ACP của agent (model và thought_level, nên có thể có effort) bằng `session/set_config_option`, nếu không thì `session/set_model`, đặt lại sau mỗi lần khởi động lại. Nếu không đổi ngay được thì có hiệu lực khi khởi động lại: Gemini khởi động lại với `-m`, còn `agy` (không có tham số model) mở phiên mới và báo model agent đang chạy. |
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

| Sự kiện | Gửi khi | Mức độ | Tin nhắn | Mặc định |
|---|---|---|---|---|
| `ticket_failed` | một ticket kết thúc với trạng thái failed | error | 🔴 ❌ Ticket t1 failed on B: dòng đầu của kết quả | bật |
| `operator_message` | coordinator trả lời bạn (tool `reply` của nó) | info | 🔵 💬 A: dòng đầu của câu trả lời | bật |
| `worker_availability` | một worker không sẵn sàng nữa, và lần nữa khi nó sẵn sàng lại | error (hết credit, lỗi thanh toán), warning (quota 100%, bị giới hạn tốc độ), info (sẵn sàng lại) | 🔴 ⛔ B unavailable: out of credits · 🟠 ⏳ B quota reached until 14:20 UTC · 🔵 ✅ B available again | bật |
| `assign_forced` | một ticket bị ép giao cho worker không sẵn sàng | warning | 🟠 ⚠️ Forced assignment: t2 to C by A (offline) | bật |
| `long_running` | một ticket đã chạy N phút kể từ khi được nhận (một lần cho mỗi lần nhận) | warning | 🟠 🐢 Ticket t3 running for 61 min on B | bật, 60 phút |
| `unacked_result` | một kết quả đã chờ xác nhận N phút (một lần cho mỗi kết quả) | warning | 🟠 📭 Result of t4 (done) not acked for 31 min | bật, 30 phút |
| `worker_offline` | một worker còn ticket queued hoặc running đã mất kết nối N phút, kể cả khi phiên của nó vẫn được ghim; khi nó kết nối lại sau đó thì có thông báo đã online lại | error (offline khi còn việc), info (online lại) | 🔴 📴 B offline for 6 min with 1 queued, 0 running · 🔵 🔌 B back online | bật, 5 phút |

**Mức độ.** Mỗi thông báo là error (🔴), warning (🟠) hoặc info (🔵), hiện trước emoji riêng của sự kiện.
- **Công tắc tổng:** `severities` trong phần cài đặt có một công tắc cho mỗi mức độ, mặc định đều bật. Thông báo chỉ được gửi khi cả sự kiện lẫn mức độ của nó đều bật. Thông báo bị bỏ qua vì mức độ thì không được ghi nhận là đã gửi và không tính vào giới hạn mỗi phút. Ticket chạy lâu hay worker offline vẫn được thông báo khi bật lại mức độ đó trong lúc điều kiện vẫn còn.
- **Theo từng chat:** mỗi chat đã kết nối có một mức tối thiểu (`min_severity`, mặc định `info`: nhận mọi thứ), đặt trên người nhận. Thông báo chỉ tới các chat mà nó đạt mức tối thiểu. Ví dụ, nhóm đặt `error` chỉ nhận lỗi.
- **Tin tóm tắt 📦** lấy mức cao nhất trong số các thông báo bị giới hạn giữ lại.
- **Send test notification** nhận một mức độ (mặc định info), dùng tiền tố của mức đó và tôn trọng mức tối thiểu của từng chat. Nó bỏ qua công tắc tổng, nên vẫn kiểm tra được một chat khi một mức độ đang tắt.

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

## Nhiều coordinator và admin

Từ migration 20 (plugin 0.21.0, "multi-coordinator đợt 1"), mỗi token là một identity, và công việc được tách theo identity. Thiết kế có trong [docs/superpowers/specs/2026-12-20-multi-coordinator-design.md](docs/superpowers/specs/2026-12-20-multi-coordinator-design.md) (tiếng Anh).

| Vai | Ai | Được làm gì |
|---|---|---|
| Admin | chủ hệ thống | đăng nhập dashboard; xem và thao tác trên mọi ticket; mặc định của worker (`set_worker_model`, thẻ Workers), cài đặt, thông báo, reset phiên; cấp, đổi và thu hồi identity |
| Coordinator | mỗi người hoặc mỗi client MCP, một token một coordinator | giao việc cho mọi worker; chỉ thấy và điều khiển ticket của mình; nhận kết quả, câu hỏi và ghi chú của ticket của mình |
| Worker | không đổi | nhận, làm, báo cáo; những gì nó gửi được định tuyến theo ticket |

**Cấp identity trên máy chạy broker.** Actor file của `--coordinator` (mặc định `A`, trên production là `master`) vẫn là coordinator với file token của nó. Admin và các coordinator khác nằm trong bảng `identities`. Các lệnh nhận `--keys`, `--oauth-config` và `--coordinator` giống `serve` (để so ID với các actor file) cùng URL database; mỗi lệnh chạy migration trước, không ghi gì vào `<keys>`, và in token mới đúng một lần. Broker đang chạy áp dụng thay đổi ngay (`LISTEN identities_changed`), không cần khởi động lại.

```bash
# các cờ của serve (thêm --oauth-config <đường dẫn> vào mỗi lệnh nếu serve có cờ này); chạy được trong bash và zsh
KEYS="$HOME/.ticket-channel"
DBURL="$HOME/.ticket-channel/database.url"
(umask 077; bun ts/broker.ts add-admin owner --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/owner.admin-token)                          # một admin
(umask 077; bun ts/broker.ts add-coordinator alice --label "Alice" --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/alice.token)                                # một coordinator (nhãn 1..40 ký tự)
(umask 077; bun ts/broker.ts rotate alice --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/alice.token)                                # token mới cho cùng ID; ticket giữ nguyên
bun ts/broker.ts revoke alice --keys "$KEYS" --coordinator master --database-url-file "$DBURL"            # chấm dứt ngay
bun ts/broker.ts list-identities --keys "$KEYS" --coordinator master --database-url-file "$DBURL"
```

`revoke` (và `rotate`, với token cũ) chấm dứt grant OAuth, phiên dashboard và ghim của identity trong một transaction, rồi đóng các socket đang mở của nó. Lệnh này cũng dùng được cho worker có file token (file đó bị bỏ qua từ đó; tự xóa nó). Actor `--coordinator` không thu hồi hay đổi token được, và admin cuối cùng không thu hồi được. Không bao giờ dán token vào chat, ticket hay log. Ticket của coordinator bị thu hồi vẫn giữ chủ; ticket đang chờ và đang chạy vẫn tiếp tục, và admin có thể ack, hủy hoặc giao lại chúng.

- **Quyền sở hữu.** Mỗi ticket của coordinator có một chủ (`owner`): coordinator đã tạo nó. Khi khởi động, broker gán các ticket cũ cho actor `--coordinator`; ticket admin tạo trên dashboard nhận `owner` (mặc định là actor `--coordinator`). Coordinator gọi tới ticket không phải của mình (`get_task`, `ack_result`, `cancel_task`, `reassign_task`, `release_lease`, `message_ticket`, `answer_question`, `depends_on`, `continue_of`) nhận 404 như thể ticket không tồn tại; dùng lại ID ticket của chủ khác nhận 409 không kèm chi tiết. `list_tasks` và `search_tickets` chỉ trả ticket của chính nó. Ticket của app vẫn có `owner` NULL và giữ phạm vi `creator` riêng.
- **Định tuyến.** Kết quả, câu hỏi, ghi chú và câu trả lời muộn đi tới chủ của ticket, được đẩy và phát lại khi kết nối. Ghi chú CI đi tới chủ của ticket mà nhánh `wip/<ticket-id>` nêu tên, nếu không thì tới actor `--coordinator`. Thông báo Telegram vẫn ở cấp admin như trước.
- **`inbox`** (chỉ coordinator, trên `/mcp` và trong Code Mode): kết nối không nhận sự kiện đẩy, như connector claude.ai, đọc kết quả chưa ack, câu hỏi đang mở và tin nhắn của mình, kèm con trỏ `after`. Hướng dẫn yêu cầu nó gọi `inbox` khi còn ticket đang chạy. Coordinator dùng `/mcp` trong 5 phút gần nhất được coi là nhận được câu hỏi `ask_master`.
- **Lease** có hiệu lực với mọi coordinator và theo từng repository ([Khóa file](#khóa-file-lease)).
- **Model.** `set_worker_model` chỉ dành cho admin; coordinator chọn theo từng ticket bằng `tier`, `model` và `effort`.
- **Dashboard.** Chỉ token admin đăng nhập được, và phiên gắn với token đó (đổi hoặc thu hồi token sẽ kết thúc phiên). Đợt 1 giữ dashboard như hiện nay, hành động với tư cách admin. Trang Identities và đăng nhập cho coordinator có ở đợt 2.
- **Worker** nhận chat từ mọi coordinator (broker gửi `from` kèm mỗi tin nhắn), và lời nhắn steer ghi rõ người gửi. `GET /v1/me` vẫn trả `coordinator` (actor `--coordinator`) cho adapter cũ.
- **Máy worker dùng chung.** Worker đang làm ticket của coordinator này có thể đọc file của coordinator khác (chấp nhận: không có sandbox theo identity).
- **Deploy:** [docs/deploy/2026-12-20-multi-coordinator-wave1.md](docs/deploy/2026-12-20-multi-coordinator-wave1.md) (tiếng Anh). `add-admin` phải chạy trước khi broker mới khởi động.

## Endpoint MCP từ xa

Broker cũng có thể tự làm MCP server tại `https://<host>/mcp` (Streamable HTTP, trả JSON). Client kết nối bằng URL và không cần cài gì trên máy. Chạy `serve` với `--public-url https://<host>` để bật máy chủ OAuth tích hợp. Không có cờ này, `/mcp` chỉ nhận bearer token tĩnh.

- **Claude Desktop hoặc claude.ai.** Vào Settings, chọn Connectors, rồi Add custom connector, và nhập `https://<host>/mcp`. Trang đăng nhập sẽ mở ra. Dán token của actor mà connector sẽ đóng vai, ví dụ nội dung `A.token` hoặc một token coordinator do `add-coordinator` in ra, rồi bấm Approve. Trang này chỉ nhận token coordinator và worker, không bao giờ nhận token admin, CI hay app. Hãy cấp cho mỗi người hoặc mỗi client một token coordinator riêng: mỗi token có ghim riêng, nên hai client dùng chung một token sẽ tranh ghim (409).
- **Claude Code dùng OAuth.** Chạy `claude mcp add --transport http tickets https://<host>/mcp` rồi xác thực qua `/mcp`.
- **Claude Code hoặc client khác dùng bearer token.** Chạy `claude mcp add --transport http tickets https://<host>/mcp --header "Authorization: Bearer $(cat ~/.ticket-channel/A.token)"`.

Bộ tool đi theo vai của actor: giống các tool trực tiếp của watcher, thêm `execute`. Client từ xa không nhận sự kiện đẩy: coordinator gọi `inbox` để lấy kết quả, câu hỏi và tin nhắn của mình (kèm con trỏ `after` mà nó trả về), và `list_tasks` để xem ticket của mình. Kết nối MCP không chiếm chỗ watcher Channels của actor.

Access token do máy chủ tích hợp cấp có hạn một giờ và chỉ dùng được trên `/mcp`. Refresh token được xoay vòng, hạn 30 ngày. Mỗi lần cấp gắn với token tĩnh đã dán lúc đăng nhập, nên thay file `.token` của actor rồi khởi động lại broker sẽ thu hồi các lần cấp của actor đó. Dùng `--mcp-allow-origin https://example.com` để cho phép client chạy trên trình duyệt từ origin khác.

## Code Mode

Khởi động Claude Code với `TICKET_CODE_MODE=1`. Dùng `search_tools` để xem các thao tác được phép và `execute` để chạy JavaScript đồng bộ qua `ticket.call(tên, tham_số)`. Một lần chạy có thể gọi tối đa 32 thao tác trong cùng một transaction PostgreSQL. Thông báo được gửi sau commit. Một lần gọi bị broker từ chối (400, 404, 409 hoặc 429, ví dụ xung đột lease) ném ra `TicketError` bắt được, có `status` và `message`; bọc lệnh gọi trong `try`/`catch` để chạy tiếp. Chỉ lần gọi đó bị hoàn tác (ghi và thông báo của nó); các lần gọi trước vẫn giữ. Lỗi mà script không bắt sẽ hoàn tác toàn bộ batch với mã lỗi của broker. 401, vượt giới hạn (32 lần gọi, CPU hoặc thời gian thực, 256 KiB), tham số sai, 5xx (hàng đợi đầy hoặc bị chặn, quá thời gian) và lỗi cơ sở dữ liệu vẫn là lỗi nặng: script không bắt được và batch bị hoàn tác. Sandbox QuickJS chỉ có API thao tác ticket. [Ví dụ coordinator giao nhiều việc bằng một lần gọi](README.md#code-mode)

## Mô hình đồng thời của broker

Broker chỉ có một luồng ghi trong tiến trình. Mọi thao tác ghi (thao tác ticket, pin, presence, báo cáo, ghi OAuth hay Telegram) chạy thành một job của một hàng đợi ghi duy nhất: mỗi lúc một transaction PostgreSQL, theo thứ tự đến. Các thao tác ghi không thể deadlock lẫn nhau, và thao tác đang chờ không giữ kết nối cơ sở dữ liệu. Thao tác đọc (`list_workers`, `list_tasks`, `get_task`, các trang dashboard) chạy song song, ngoài hàng đợi. Một script Code Mode là một job, các lần đọc của nó dùng chung transaction đó. Thông báo tới watcher và dashboard chỉ được gửi sau commit.

Job chạy quá 30 giây bị hoàn tác với mã 503. Khi đã có 1000 thao tác ghi đang chờ, thao tác ghi mới nhận 503 ngay; client thử lại sau ít giây. Riêng việc giải phóng hay reset session, lệnh dừng và ngắt kết nối thì được thử lại tối đa 30 giây khi hàng đợi đầy. Session đã được pin thì đọc mà không phải chờ hàng đợi. Một thao tác đọc thuần (`list_workers`, `list_tasks`, `get_task`, và trên `/mcp` là `initialize` và `tools/list`) từ session broker chưa ghi nhớ, ví dụ sau khi khởi động lại, cũng vậy: broker kiểm tra dòng pin trên pool, còn việc pin được làm mới ở chế độ nền. Mọi yêu cầu khác vẫn pin qua hàng đợi và nhận 503 khi hàng đợi đầy. Thao tác ghi không cần thông tin xác thực (đăng ký, cấp quyền và token OAuth, đăng nhập dashboard) chỉ được chạy tối đa 8 cùng lúc, kèm giới hạn tốc độ theo địa chỉ; vượt quá thì nhận 429. Khi bảng client OAuth đã đầy (500 client), một lần đăng ký trước hết dọn các client nhàn rỗi và chưa từng dùng (tối đa mỗi phút một lần) và chỉ nhận 503 nếu bảng vẫn đầy. Khi tắt, broker ngừng nhận kết nối và thao tác ghi (503) và không bắt đầu replay kết nối lại mới, hoàn tất các thao tác ghi đã nhận và trả lời người gọi (tối đa 20 giây), đóng các kết nối còn lại, cho Telegram tối đa 3 giây để dừng, để các replay và push đang chạy kết thúc (tối đa 5 giây; phần bị cắt ghi một dòng `skipped`), rồi đóng pool cơ sở dữ liệu và thoát. Trường hợp xấu nhất khoảng 30 giây; hãy đặt thời gian chờ dừng của service ít nhất 35 giây. `GET /api/info` cho xem tổng số của hàng đợi; khi đã đăng nhập, `GET /api/write-queue` (và trường `write_queue` của overview) cho xem số lượng và thời gian theo từng thao tác. Khi bận, log của broker in một dòng `write-queue:` mỗi phút. [Chi tiết trong tài liệu thiết kế](docs/superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md#14-broker-concurrency-model-goal-11)

**Đứng sau reverse proxy.** Giới hạn tốc độ theo địa chỉ dùng địa chỉ của peer TCP, nên sau một proxy mọi client dùng chung giới hạn của proxy. Hãy khai báo proxy bằng `serve --trusted-proxy IP` (lặp lại được, mặc định không có; chỉ địa chỉ IP, không nhận dải). Broker chỉ đọc `X-Forwarded-For` với request đến từ một proxy tin cậy; client là mục ngoài cùng bên phải mà bản thân không phải proxy tin cậy. Header sai định dạng thì quay về dùng peer, và client không phải proxy tin cậy không thể đổi địa chỉ của mình bằng header. Production đứng sau ingress-nginx, nơi mọi client bên ngoài đến từ 10.19.46.1: người vận hành thêm `--trusted-proxy 10.19.46.1` vào unit của broker khi triển khai. Worker đến broker qua SSH tunnel từ 127.0.0.1 và không cần cờ này.

## Cài trực tiếp, nâng cấp và so sánh với Rust

```bash
bun install --frozen-lockfile
bun run broker init --keys ~/.ticket-channel --worker review --worker docs
# Một dòng chứa URL postgres://, chỉ user chạy broker được đọc.
bun run broker serve --keys ~/.ticket-channel --database-url-file ~/.ticket-channel/database-url
```

`serve` đọc URL database từ `--database-url-file`, hoặc từ `TICKET_DATABASE_URL` nếu không có cờ này. Migration schema chạy khi khởi động. Khi nâng cấp từ SQLite, dừng broker cũ rồi sao chép dữ liệu một lần bằng `bun run broker migrate-sqlite --db ~/.ticket-channel/tickets.sqlite3 --database-url-file ~/.ticket-channel/database-url`. Lệnh này chạy lại an toàn, giữ thứ tự ticket và để trống thời gian của ticket cũ. Sau đó truyền thư mục khóa và cấu hình OAuth hiện có cho broker TypeScript.

Mỗi actor chỉ giữ một phiên. Watcher gửi `X-Ticket-Session` với id tạo một lần cho mỗi tiến trình, và broker ghim actor vào phiên đầu tiên. Tiến trình watcher khởi động lại sẽ bị từ chối (409) cho tới khi chủ hệ thống bấm **Reset session** trên dashboard tại `/dashboard/` (chỉ token admin đăng nhập được). Test cần `TEST_DATABASE_URL` trỏ tới role PostgreSQL có quyền tạo database. Nếu chuyển về broker Rust, khởi động watcher ở chế độ tool trực tiếp. Mỗi database chỉ dùng với một broker tại một thời điểm. [Lệnh chạy lại benchmark và đăng ký watcher cho từng project](README.md#native-install-upgrade-and-compare-with-rust)

### Kiểm tra (Checks)

`bun run check:changed` là cổng kiểm tra duy nhất cho mỗi ticket: chạy một lần sau lần sửa cuối ([cách chọn test](docs/check-changed.md)). Toàn bộ test (`bun run test:full --shards 12`) chạy trong CI; lần tích hợp cũng chạy, nhưng chỉ cho tới khi CI hoạt động.

### Chạy test

Các test của channel dùng `scripts/test-venv.ts` để tạo và dùng lại môi trường Python ảo có sẵn các gói trong `requirements.txt`. Đặt `TICKET_PYTHON` để dùng Python đã cài các gói đó, hoặc chạy `export TICKET_PYTHON="$(bun scripts/test-venv.ts)"` để các shard dùng chung Python trong bộ nhớ đệm.

`bun run test:full` chạy mọi file test mà `bun test` sẽ chạy trong repo (trong `ts/` và `scripts/`; số file được in ra), chia thành các shard chạy cùng lúc (mặc định 4, đổi bằng `--shards N`). Giống các lần chạy tích hợp, lệnh này bỏ các biến `TICKET_*` (in ra tên của chúng) và đặt `TICKET_FABLE_PROBE_SECONDS=0`. Các biến đầu vào của test `TICKET_REQUIRE_SANDBOX`, `TICKET_PYTHON` và `TICKET_STATUSLINE_PYTHON` được giữ lại khi đã đặt. Mỗi shard là một tiến trình `bun test` riêng với `TMPDIR` (và `TMP`, `TEMP`) riêng, và mỗi file test vẫn tự tạo database `tc_test_*` tên ngẫu nhiên của mình. Runner in số test pass, skip, fail và thời gian chạy của từng shard và tổng cộng, ghi tên từng test lỗi kèm shard của nó, và thoát với mã khác 0 nếu có shard lỗi, crash hoặc quá thời gian (`--shard-timeout MIN`, mặc định 30). Mọi tiến trình mà một shard khởi động đều mang dấu `TEST_FULL_RUN`. Khi quá thời gian, khi bấm Ctrl-C, khi nhận SIGTERM, SIGHUP hoặc SIGQUIT, và khi một shard kết thúc, runner dừng mọi tiến trình mang dấu đó, kể cả tiến trình đã rời session của shard: SIGTERM, rồi SIGKILL sau vài giây. Các shard cũng chết theo runner (`setpriv --pdeathsig KILL`). Log của các shard nằm trong thư mục `test-full-*` mà runner in ra. Sau dòng `Ran N tests`, runner in một dòng cho CI đọc: `TEST_FULL_SUMMARY {"pass":N,"fail":N,"skip":N,"todo":N,"failing":["s2: tên test"],"problems":["s3: CRASHED (exit 1); see …"]}`.

```bash
TEST_DATABASE_URL=... bun run test:full                # 4 shard
TEST_DATABASE_URL=... bun run test:full --shards 12
TEST_DATABASE_URL=... bun run test:full worker e2e     # chỉ các file có "worker" hoặc "e2e" trong đường dẫn
TEST_DATABASE_URL=... bun run test:full --record       # cập nhật thêm scripts/test-durations.json
```

Các shard được cân bằng theo thời gian chạy từng file trong `scripts/test-durations.json` (theo kích thước file nếu file chưa có trong đó). Chạy lại với `--record` sau khi thêm hoặc sửa test chậm. Không có nhóm isolated: mọi file đều chạy trong một shard. Các self-check của sandbox Claude có thể chạy ở nhiều shard. Mỗi self-check dọn các tệp canary do chính nó tạo và chỉ dọn canary còn sót khi chúng đã ít nhất 10 phút tuổi. Test của chính runner (`scripts/test-sharded.test.ts`) nằm trong lần chạy; chạy riêng bằng `bun test scripts/`.

## Đổi tên coordinator

`rename-actor` đổi một ID actor ở mọi bảng và trường sự kiện có lưu ID đó, trong một transaction, ví dụ đổi coordinator `A` thành `master`. Văn bản tự do như nội dung ticket và tin nhắn giữ nguyên. Hãy dừng broker trước: mỗi broker đang chạy giữ một advisory lock của PostgreSQL, và `rename-actor` từ chối khi lock đó đang bị giữ, khi còn client khác kết nối (trừ khi có `--ignore-other-connections`), khi không khóa được 11 bảng trong 5 giây, khi schema không phải phiên bản nó biết (migration 8), và khi ID mới đã có dữ liệu. Mã thoát là 0 khi đã đổi (hoặc không có gì để đổi, hoặc đã đổi từ trước), 1 khi từ chối hoặc lỗi, 2 khi dùng sai tham số. URL lấy từ `--database-url-file`, rồi `--database-url`, rồi `TICKET_DATABASE_URL`, rồi `DATABASE_URL`, và không bao giờ được in ra.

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
