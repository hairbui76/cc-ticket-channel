# Phát triển

[English](development.md) · Tiếng Việt · [README](../../README.vi.md)

[CODEMAP.md](../../CODEMAP.md) (tiếng Anh) cho biết file nào làm gì. Trang này nói về cách broker xử lý đồng thời, các bước kiểm tra và test, và những điều cần biết khi sửa adapter.

- [Chuẩn bị](#chuẩn-bị)
- [Kiểm tra](#kiểm-tra)
- [Chạy test](#chạy-test)
- [Mô hình đồng thời](#mô-hình-đồng-thời)
- [Migration của database](#migration-của-database)
- [Adapter dựa vào những gì](#adapter-dựa-vào-những-gì)
- [Broker Rust và benchmark](#broker-rust-và-benchmark)
- [Tài liệu thiết kế](#tài-liệu-thiết-kế)

## Chuẩn bị

```bash
bun install --frozen-lockfile
bun run typecheck
```

Test cần một role PostgreSQL có quyền tạo database. Mỗi file test tự tạo và xóa database `tc_test_*` của nó. Ví dụ với Docker: `docker run -d --rm -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16`.

```bash
TEST_DATABASE_URL=postgres://user:password@127.0.0.1/postgres bun test
TEST_DATABASE_URL=... uv run --with-requirements requirements.txt python smoke_test.py
```

## Kiểm tra

`bun run check:changed` là cổng kiểm tra duy nhất cho mỗi ticket: chạy một lần sau lần sửa cuối ([cách chọn test](../check-changed.md)). Toàn bộ test (`bun run test:full --shards 12`) chạy trong CI ([docs/ci.md](../ci.md), tiếng Anh); lần tích hợp cũng chạy, nhưng chỉ cho tới khi CI hoạt động.

## Chạy test

Các test của channel dùng `scripts/test-venv.ts` để tạo và dùng lại môi trường Python ảo có sẵn các gói trong `requirements.txt`. Đặt `TICKET_PYTHON` để dùng Python đã cài các gói đó, hoặc chạy `export TICKET_PYTHON="$(bun scripts/test-venv.ts)"` để các shard dùng chung Python trong bộ nhớ đệm.

`bun run test:full` chạy mọi file test mà `bun test` sẽ chạy trong repo (trong `ts/` và `scripts/`; số file được in ra), chia thành các shard chạy cùng lúc (mặc định 4, đổi bằng `--shards N`). Giống các lần chạy tích hợp, lệnh này bỏ các biến `TICKET_*` (in ra tên của chúng) và đặt `TICKET_FABLE_PROBE_SECONDS=0`. Các biến đầu vào của test `TICKET_REQUIRE_SANDBOX`, `TICKET_PYTHON` và `TICKET_STATUSLINE_PYTHON` được giữ lại khi đã đặt. Mỗi shard là một tiến trình `bun test` riêng với `TMPDIR` (và `TMP`, `TEMP`) riêng, và mỗi file test vẫn tự tạo database `tc_test_*` tên ngẫu nhiên của mình. Runner in số test pass, skip, fail và thời gian chạy của từng shard và tổng cộng, ghi tên từng test lỗi kèm shard của nó, và thoát với mã khác 0 nếu có shard lỗi, crash hoặc quá thời gian (`--shard-timeout MIN`, mặc định 30). Mọi tiến trình mà một shard khởi động đều mang dấu `TEST_FULL_RUN`. Khi quá thời gian, khi bấm Ctrl-C, khi nhận SIGTERM, SIGHUP hoặc SIGQUIT, và khi một shard kết thúc, runner dừng mọi tiến trình mang dấu đó, kể cả tiến trình đã rời session của shard: SIGTERM, rồi SIGKILL sau vài giây. Các shard cũng chết theo runner (`setpriv --pdeathsig KILL`). Log của các shard nằm trong thư mục `test-full-*` mà runner in ra. Sau dòng `Ran N tests`, runner in một dòng cho CI đọc: `TEST_FULL_SUMMARY {"pass":N,"fail":N,"skip":N,"todo":N,"failing":["s2: tên test"],"problems":["s3: CRASHED (exit 1); see …"]}`.

```bash
TEST_DATABASE_URL=... bun run test:full                # 4 shard
TEST_DATABASE_URL=... bun run test:full --shards 12
TEST_DATABASE_URL=... bun run test:full worker e2e     # chỉ các file có "worker" hoặc "e2e" trong đường dẫn
TEST_DATABASE_URL=... bun run test:full --record       # cập nhật thêm scripts/test-durations.json
```

Các shard được cân bằng theo thời gian chạy từng file trong `scripts/test-durations.json` (theo kích thước file nếu file chưa có trong đó). Chạy lại với `--record` sau khi thêm hoặc sửa test chậm. Không có nhóm isolated: mọi file đều chạy trong một shard. Các self-check của sandbox Claude có thể chạy ở nhiều shard. Mỗi self-check dọn các tệp canary do chính nó tạo và chỉ dọn canary còn sót khi chúng đã ít nhất 10 phút tuổi. Test của chính runner (`scripts/test-sharded.test.ts`) nằm trong lần chạy; chạy riêng bằng `bun test scripts/`.

## Mô hình đồng thời

Broker chỉ có một luồng ghi trong tiến trình. Mọi thao tác ghi (thao tác ticket, pin, presence, báo cáo, ghi OAuth hay Telegram) chạy thành một job của một hàng đợi ghi duy nhất: mỗi lúc một transaction PostgreSQL, theo thứ tự đến. Các thao tác ghi không thể deadlock lẫn nhau, và thao tác đang chờ không giữ kết nối cơ sở dữ liệu. Thao tác đọc (`list_workers`, `list_tasks`, `get_task`, các trang dashboard) chạy song song, ngoài hàng đợi. Một script Code Mode là một job, các lần đọc của nó dùng chung transaction đó. Thông báo tới watcher và dashboard chỉ được gửi sau commit.

**Giới hạn.** Job chạy quá 30 giây bị hoàn tác với mã 503. Khi đã có 1000 thao tác ghi đang chờ, thao tác ghi mới nhận 503 ngay; client thử lại sau ít giây. Riêng việc giải phóng hay reset session, lệnh dừng và ngắt kết nối thì được thử lại tối đa 30 giây khi hàng đợi đầy. Session đã được pin thì đọc mà không phải chờ hàng đợi. Một thao tác đọc thuần (`list_workers`, `list_tasks`, `get_task`, và trên `/mcp` là `initialize` và `tools/list`) từ session broker chưa ghi nhớ, ví dụ sau khi khởi động lại, cũng vậy: broker kiểm tra dòng pin trên pool, còn việc pin được làm mới ở chế độ nền. Mọi yêu cầu khác vẫn pin qua hàng đợi và nhận 503 khi hàng đợi đầy.

**Ghi công khai.** Thao tác ghi không cần thông tin xác thực (đăng ký, cấp quyền và token OAuth, đăng nhập dashboard) chỉ được chạy tối đa 8 cùng lúc, kèm giới hạn tốc độ theo địa chỉ; vượt quá thì nhận 429. Khi bảng client OAuth đã đầy (500 client), một lần đăng ký trước hết dọn các client nhàn rỗi và chưa từng dùng (tối đa mỗi phút một lần) và chỉ nhận 503 nếu bảng vẫn đầy. Địa chỉ client khi có proxy: [Đứng sau reverse proxy](install.vi.md#đứng-sau-reverse-proxy).

**Khi tắt.** Khi tắt, broker ngừng nhận kết nối và thao tác ghi (503) và không bắt đầu replay kết nối lại mới, hoàn tất các thao tác ghi đã nhận và trả lời người gọi (tối đa 20 giây), đóng các kết nối còn lại, cho Telegram tối đa 3 giây để dừng, để các replay và push đang chạy kết thúc (tối đa 5 giây; phần bị cắt ghi một dòng `skipped`), rồi đóng pool cơ sở dữ liệu và thoát. Trường hợp xấu nhất khoảng 30 giây; hãy đặt thời gian chờ dừng của service ít nhất 35 giây.

**Số liệu.** `GET /api/info` cho xem tổng số của hàng đợi; khi đã đăng nhập, `GET /api/write-queue` (và trường `write_queue` của overview) cho xem số lượng và thời gian theo từng thao tác. Khi bận, log của broker in một dòng `write-queue:` mỗi phút. [Chi tiết trong tài liệu thiết kế](../superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md#14-broker-concurrency-model-goal-11) (tiếng Anh).

## Migration của database

Migration là một danh sách có thứ tự trong [`ts/db.ts`](../../ts/db.ts); broker chạy các migration còn thiếu khi khởi động. Những migration mà tài liệu khác nhắc tới:

| Migration | Thêm gì |
|---|---|
| 6, 8 | Giá token; giá đọc cache của Haiku 5.5 |
| 9 | Loại phiên `claude`, bên cạnh `channel`, `codex`, `gemini` và `mcp`; bảng `released_sessions` (actor, session_id, released_at, stopped) ghi các phiên đã giải phóng để chúng không ghim lại được. `stopped` đánh dấu lần dừng sạch hiện tại cho phần thông báo. |
| 10 | `ticket_leases` |
| 11 | Trạng thái ticket `cancelled`. Hãy dừng broker trước khi nó chạy ([runbook](../../deploy/systemd/README.md#goal-10-deploy-order-reassign-cancel-worker-state), tiếng Anh). |
| 13 | `ticket_questions`; `rename-actor` xử lý cả `worker` và `answered_by` của bảng này |
| 20 | `identities`, `tickets.owner`, `ticket_leases.repo` |
| 21 | Mật khẩu trên identity |

## Adapter dựa vào những gì

**Đã xác minh trên Claude Code 2.1.336** (`claude --help`, các schema trong bundle, và một lần chạy headless được ghi lại trong `ts/testing/fixtures/claude-stream.jsonl`, đã che thông tin):

- các cờ nêu ở [Worker Claude](workers.vi.md#worker-claude);
- một mục của `--agents` là `{description, prompt, model?, effort?, tools?, …}`;
- `effort` nhận `low|medium|high|xhigh|max`;
- dạng của `system/init`, `assistant`, `rate_limit_event` và `result` trong stream;
- các giá trị lỗi assistant (`authentication_failed`, `billing_error`, `rate_limit`, `overloaded`, …);
- `--strict-mcp-config` không kết nối MCP server nào của plugin ("This session runs with --strict-mcp-config, which connects no plugin servers"), nhưng không tắt hook của plugin: vì vậy cần `CLAUDE_CONFIG_DIR` riêng;
- `CLAUDE_CODE_OAUTH_TOKEN` trong môi trường được dùng trước mọi thông tin đăng nhập đã lưu (chỉ `ANTHROPIC_API_KEY` đứng trước nó), nên một `CLAUDE_CONFIG_DIR` mới không cần `.credentials.json`;
- `--forward-subagent-text` chuyển tiếp văn bản và khối suy nghĩ của subagent (với `--print` và stream-json); mức dùng theo từng tin nhắn của nó không có trong tài liệu, nên worker dựa vào `modelUsage`.

**Lần kiểm tra staging phải xác nhận trên `agy` thật:**

- `agy acp` và hai cờ;
- `initialize` có báo `loadSession` không;
- phiên trả về tùy chọn cấu hình hay `models`, và định dạng của chúng;
- có `session/set_model` không;
- định dạng đầu ra của `agy models`;
- nội dung lỗi quota của prompt.

Các bước kiểm tra staging nằm ở [deploy/staging/README.md](../../deploy/staging/README.md) (tiếng Anh).

## Broker Rust và benchmark

`src/` là một broker cũ viết bằng Rust, lưu dữ liệu trong SQLite. Nếu chuyển về broker Rust, khởi động watcher ở chế độ tool trực tiếp. Mỗi database chỉ dùng với một broker tại một thời điểm.

Để đo lại độ trễ, cài Rust 1.100 trở lên, Bun và uv, rồi chạy từ thư mục gốc của repo:

```bash
cargo build --release --locked
bun install --frozen-lockfile
uv run --no-project --with-requirements requirements.txt python benchmark.py
```

Ví dụ một lần chạy trên máy cục bộ với 100.000 ticket đã xong, bốn worker đang kết nối, cùng một watcher MCP và 120 mẫu đo cho mỗi trường hợp. Đồng hồ dừng khi watcher nhận được sự kiện giao việc cuối cùng. Thời gian của model và độ trễ internet không nằm trong phép đo này.

| Cách giao | Rust p95 | TypeScript p95 | TypeScript Code Mode p95 |
| --- | ---: | ---: | ---: |
| 1 ticket | 2,73 ms | 2,27 ms | 3,70 ms |
| 8 ticket, gọi trực tiếp lần lượt | 21,98 ms | 17,74 ms | 4,39 ms trong một batch |
| 8 ticket, gọi trực tiếp song song | 16,65 ms | 19,03 ms | 4,39 ms trong một batch |

Kết quả với một ticket dao động giữa các lần chạy. Lợi ích chính ở đây là gộp việc: ít lệnh gọi MCP hơn, và mọi ticket được commit trong một transaction.

## Tài liệu thiết kế

Tất cả bằng tiếng Anh:

- [Broker, chat và dashboard](../superpowers/specs/2026-12-04-postgres-chat-dashboard-design.md)
- [Nhiều coordinator](../superpowers/specs/2026-12-20-multi-coordinator-design.md)
- [Mật khẩu và tab Identities](../superpowers/specs/2026-12-22-passwords-identities-ui-design.md)
- [docs/ask-master.md](../ask-master.md), [docs/leases.md](../leases.md), [docs/check-changed.md](../check-changed.md) và `docs/design/`
