# Dashboard, mức dùng và thông báo

[English](dashboard.md) · Tiếng Việt · [README](../../README.vi.md)

Dashboard nằm ở `/dashboard/` trên broker. Chỉ admin đăng nhập được, bằng ID và mật khẩu ([Mật khẩu](identities.vi.md#mật-khẩu)).

- [Các tab](#các-tab)
- [Bảng ticket](#bảng-ticket)
- [Mức dùng gói](#mức-dùng-gói)
- [Refresh](#refresh)
- [Token đã dùng](#token-đã-dùng)
- [Bảng giá](#bảng-giá)
- [Thông báo Telegram](#thông-báo-telegram)

## Các tab

| Tab | Hiển thị gì, làm được gì |
|---|---|
| Overview | Số ticket, việc cần chú ý, thẻ token usage, và mức dùng gói của từng tài khoản |
| Tickets | Ticket của mọi coordinator kèm lịch sử, xem dạng [bảng](#bảng-ticket) hoặc danh sách. **New ticket** để giao việc; ticket đang chờ có thể [giao lại hoặc hủy](coordinators.vi.md#giao-lại-hoặc-hủy-ticket-đang-chờ). |
| Workers | Mỗi worker một thẻ: kết nối, tài khoản, [model và effort](workers.vi.md#model-và-effort), [sẵn sàng hay không](workers.vi.md#worker-sẵn-sàng-hay-không), lease, mức dùng, **Reset session** |
| Leases | Các file đang được ticket giữ ([Khóa file](coordinators.vi.md#khóa-file-lease)) |
| Chat | Nhắn cho coordinator hoặc worker, và dừng ticket đang chạy |
| History | Mọi sự kiện |
| Usage | [Token và chi phí](#token-đã-dùng) |
| Settings | [Thông báo](#thông-báo-telegram), [bảng giá](#bảng-giá) và các mức model (tier) |
| Identities | Ai được kết nối ([Identity](identities.vi.md#tab-identities)) |

Trên điện thoại (màn hình hẹp hơn 720 px), dashboard có thanh ứng dụng cố định ở trên. Nút menu trên thanh này, hoặc vuốt từ mép trái, mở ngăn kéo chứa các mục điều hướng, menu giao diện và Sign out. Ở đó Overview dùng các ô đếm thu gọn.

Biểu tượng ứng dụng và tiêu đề **Ticket broker** ở đầu trang dẫn về Overview (trên điện thoại là biểu tượng trên thanh ứng dụng), và dashboard có favicon, biểu tượng màn hình chính và web app manifest. Thẻ **Token usage** trên Overview hiển thị token hôm nay và trong 7 ngày, **Spent (API key)** và **API-equivalent (estimate)** trong 7 ngày, cùng biểu đồ 7 ngày có tooltip cho từng ngày; **View usage →** mở tab Usage. Trên tab Workers, màn hình rộng hiển thị tối đa 3 thẻ mỗi hàng, và mỗi phần của thẻ (tài khoản, huy hiệu, lease, model, số đếm, mức dùng, thao tác) bắt đầu ở cùng độ cao trên mọi thẻ trong hàng. Trong **Settings → Notifications**, Cooldown, Max/min và **Save settings** nằm trên hàng tiêu đề của Notification events.

Trang được dựng thế nào và cách chạy với server giả lập: [dashboard/README.md](../../dashboard/README.md) (tiếng Anh).

## Bảng ticket

**Board** và **List** ở đầu tab Tickets dùng để đổi cách xem; trình duyệt nhớ lựa chọn này. Khi chưa chọn, điện thoại mở danh sách, màn hình rộng hơn mở bảng. Trên bảng, mỗi ticket nằm trong một trong năm cột:

| Cột | Ticket |
|---|---|
| Waiting | Đang chờ hoặc bị chặn. Thẻ cho biết vị trí trong hàng đợi của worker, hoặc lý do bị chặn. |
| Running | Đang chạy, kèm thời gian đã chạy so với ước tính |
| Needs you | Đang chạy và có câu hỏi chưa trả lời, hoặc thất bại mà chưa được xác nhận |
| To review | Đã xong, chưa được xác nhận |
| Done | Đã xác nhận hoặc đã hủy, mới nhất ở trên; ticket cũ hơn được tải khi bạn bấm xem thêm |

- **Chồng thẻ.** Trong cột dài, từ bốn ticket giống nhau của cùng một goal được gộp thành một thẻ, ví dụ "label66 · 64 waiting on 5 workers". Bấm vào để mở ngay tại chỗ.
- **Làn.** Menu cuối nhóm bảng theo goal, worker hoặc owner.
- **Bộ lọc.** Các nút, menu và ô tìm kiếm thu hẹp bảng. Bộ lọc nằm trong địa chỉ trang, nên có thể lưu dấu trang hoặc gửi cho người khác.
- **Khung ticket.** Bấm một thẻ để mở ticket bên cạnh bảng (toàn màn hình trên điện thoại), gồm câu hỏi, kết quả, hướng dẫn, file, lịch sử, các thao tác, và nút sang thẻ trước hoặc sau. Esc để đóng.
- **Giao lại.** Khi chia làn theo worker, kéo một thẻ đang chờ sang làn của worker khác. Broker kiểm tra như với nút **Reassign**; thẻ bị từ chối vẫn ở chỗ cũ. Bằng bàn phím, bấm M trên thẻ đang chờ được chọn. Các thẻ khác không kéo được: trạng thái chỉ đổi do chính công việc hoặc do một thao tác.

Các phím mũi tên, Home và End di chuyển giữa các thẻ.

## Mức dùng gói

Mọi client báo mức dùng gói của tài khoản qua `POST /v1/usage`, với cùng các header phiên như khi gọi tool. Không có gì được gửi sau khi phiên bị reset hoặc bị từ chối vì đã ghim vào phiên khác.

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
- **Worker Claude và `agy`.** Adapter tự báo: [Claude](workers.vi.md#mức-dùng-quota-và-token), [`agy`](workers.vi.md#worker-antigravity-hoặc-gemini).

Lỗi khi báo mức dùng chỉ được ghi log một lần cho mỗi loại và không ảnh hưởng đến ticket.

## Refresh

Hàng tab hiển thị trạng thái kết nối trực tiếp và thời điểm cập nhật gần nhất; trên điện thoại phần này nằm dưới các tab. Nút **Refresh** ở Overview > Accounts yêu cầu các worker gửi số liệu mới ngay. Menu của nút đặt chu kỳ làm mới tự động (Off, 10s, 30s, 1m, 5m, 10m hoặc 30m; mặc định tắt, lưu trong trình duyệt, tạm dừng khi tab bị ẩn).

- Nút này gọi `POST /api/usage/refresh`. Broker gửi `{"kind": "usage_refresh", "request_id": "…"}` tới mọi worker đang kết nối mà client đã gửi `X-Ticket-Capabilities: usage-refresh` khi kết nối (`channel.py` và cả ba adapter worker đều gửi). Broker không bao giờ gửi sự kiện này cho coordinator hay cho client cũ, vì client cũ sẽ hiểu nhầm một sự kiện lạ thành một task.
- Broker chờ tối đa 5 giây để mỗi worker được hỏi lưu một báo cáo, rồi trả về `{requested, reported, pending}`. `pending` là các worker chưa trả lời kịp. Báo cáo có `observed_at` bằng với báo cáo đã lưu vẫn được tính, nên status line không đổi vẫn tính là đã trả lời.
- Mỗi 10 giây chỉ làm mới được một lần cho tất cả mọi người (nếu không sẽ nhận 429 kèm `retry_after`), và việc làm mới không thêm gì vào History.
- **Cách các client trả lời.** Watcher của Claude gửi lại file status line ngay. Nó cũng chạy lần dò Fable, nhưng chỉ khi lần dò gần nhất đã cách hơn 5 phút, với thời hạn 3 giây, nên việc làm mới không bao giờ thêm quá một lần dò mỗi 5 phút. Codex worker gọi `account/rateLimits/read` với thời hạn 4 giây. Nếu lệnh đó lỗi thì nó không gửi gì, và worker hiện là pending. Mỗi client bắt đầu tối đa một lần làm mới mỗi 5 giây.

## Token đã dùng

Tab **Usage** thống kê token theo actor, tài khoản, model, ticket hoặc ngày. Broker lưu mỗi sự kiện từ `POST /v1/tokens` một lần theo cặp actor và khóa sự kiện. Các trường gồm `input` cho đầu vào mới, `cached_input` cho lượt đọc cache, `cache_creation` cho lượt ghi cache và `output` cho toàn bộ đầu ra. Broker cộng bốn trường này và coi giá trị thiếu là 0. `reasoning` là phần suy luận đã nằm trong `output`, chỉ dùng để tham khảo.

| Client và phiên bản đã xác minh | Trường nguồn |
| --- | --- |
| Claude Code 2.1.336 | Tin nhắn assistant đã kết thúc trong transcript JSONL có `message.id`, `message.model` và `message.usage` với `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` cùng `cache_creation.ephemeral_1h_input_tokens` nếu có. Khóa là `<session>:<message id>`. |
| Codex App Server 0.173.0 | `thread/tokenUsage/updated` cung cấp `threadId`, `turnId` và bộ đếm tích lũy `tokenUsage.total`. Mỗi turn dùng chênh lệch của `inputTokens` sau khi trừ `cachedInputTokens` và `cacheWriteInputTokens`, hai số đếm cache đó, `outputTokens`, `reasoningOutputTokens` và `totalTokens` gốc. Khóa là `<thread>:<turn>`. |
| Antigravity ACP 1.5.24 | Kết quả `session/prompt` có `inputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `outputTokens`, `thoughtTokens` và `totalTokens`. Tổng trong mẫu staging bỏ qua lượt ghi cache và không cộng riêng token suy luận. Client coi `thoughtTokens` là một phần của `outputTokens`. Khóa là `<session>:<prompt UUID>`. |

Codex và ACP gửi ID ticket của turn hoặc prompt. Giá trị null chỉ chat/idle. Khi Claude bỏ trống trường này, broker dùng ticket actor đang chạy tại thời điểm sự kiện. Broker chỉ giữ ID gửi lên nếu ticket được giao đúng actor. Theo mặc định watcher bắt đầu ở cuối transcript Claude đầu tiên. Đặt `TICKET_TOKENS_BACKFILL=1` trước lần chạy đầu để đọc cả lịch sử của transcript đó.

Trên Linux, `statusline.py` ghi file bàn giao quyền 0600 tại `~/.ticket-channel/claude-tokens/<boot-id>-<Claude-pid>-<start-ticks>.json`. Đặt `TICKET_TOKENS_SOURCE` ở cả status line lẫn watcher để dùng đường dẫn riêng. File chứa ID phiên, đường dẫn transcript, model và chế độ thanh toán. Với phiên API key, script chép `cost.total_cost_usd` từ đầu vào status line sang trường `cost_usd` khi có số liệu. Watcher gửi phần tăng so với mẫu trước trong cùng phiên. Phiên mới hoặc chi phí giảm sẽ thiết lập mốc mới. Các trường `context_window.total_*_tokens` chỉ phản ánh request gần nhất. Đầu vào tích lũy `cumulative_usage` được ghi thành `cumulative` trong file bàn giao và có thể dùng để lấy chênh lệch khi không có transcript. Watcher lưu checkpoint theo actor tại `~/.ticket-channel/<actor>.tokens-state`, có thể đổi bằng `TICKET_TOKENS_STATE`.

**Spent (API key)** lấy chi phí thực từ client khi batch khai báo `cost_source: "client"`. Broker dùng bảng giá cho các sự kiện API key thiếu chi phí client. **API-equivalent (estimate)** tính theo bảng giá cho tài khoản thuê bao hoặc chưa rõ chế độ thanh toán. Dashboard hiển thị riêng hai khoản và dùng `—` khi thiếu giá.

## Bảng giá

**Settings → Prices** chỉnh giá USD cho mỗi triệu token theo ID model chính xác hoặc tiền tố kết thúc bằng `*`. Broker ưu tiên giá khớp chính xác, rồi đến tiền tố dài nhất, và nhận alias Claude cùng hậu tố effort. Mức context dài áp dụng cho sự kiện có đầu vào mới cộng đọc và ghi cache vượt ngưỡng. Mức này có giá đầu vào và đầu ra riêng, cùng giá đọc cache tùy chọn; nếu để trống, giá đọc cache của dòng được dùng. Giá ghi cache mặc định là 1,25 lần giá đầu vào cho 5 phút và 2 lần cho 1 giờ. [Giá prompt caching của Anthropic](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching)

Migration 6 nạp [bảng giá ban đầu](../../ts/db.ts) theo danh sách Claude của chủ hệ thống và các trang giá đã đối chiếu ngày **2026-12-04**. Migration 8 bổ sung giá đọc cache của Haiku 5.5.

- **Claude.** Giá đầu vào/đầu ra/đọc cache của Opus 5.5 là 4/20/0,20, Sonnet 5.5 là 2/10/0,10 và Fable 5.2 là 8/40/0,20. Haiku 5.5 dùng 0,10/0,50/0,01 và chuyển sang 0,50/2,50/0,05 khi prompt vượt 100.000 token; chủ hệ thống đã duyệt giá đọc cache này từ trang của Anthropic. Migration 8 chỉ đặt chúng khi giá đọc cache của dòng Haiku vẫn trống, nên giá đã sửa trong Settings → Prices được giữ nguyên. [Bảng giá Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)
- **Codex.** Giá Standard cho GPT-6.2 Astra và Sol, GPT-6.1 Sol và Terra, cùng GPT-6 Astra, Sol và Luna. [Bảng giá OpenAI API](https://developers.openai.com/api/docs/pricing)
- **Gemini.** Giá Standard trả phí cho Gemini 4 Carbon, Neon, Hydrogen và Argon, cùng Gemini 3.1 Pro Preview. [Bảng giá Gemini API](https://ai.google.dev/gemini-api/docs/pricing)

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
| `worker_model_set` | coordinator đổi model mặc định của một worker (chỉ có thể trước 0.21.0; thay đổi của admin không gửi gì) | info | 🔵 🎛️ A set B's default model to claude-opus-5-5 · high | bật |
| `sandbox_off` | một worker Claude chạy phiên không có [sandbox](workers.vi.md#sandbox) (một lần cho mỗi lần phiên khởi động) | warning | 🟠 🔓 B runs Claude sessions WITHOUT the sandbox: they see the whole home directory | bật |
| `worker_question` | câu hỏi của worker không tới được coordinator, hoặc 10 phút chưa được trả lời ([Câu hỏi](coordinators.vi.md#câu-hỏi-từ-worker)) | info | 🔵 ❓ B asks about t5 (question 7; A is offline): phần đầu của câu hỏi | bật |

**Mức độ.** Mỗi thông báo là error (🔴), warning (🟠) hoặc info (🔵), hiện trước emoji riêng của sự kiện.
- **Công tắc tổng:** `severities` trong phần cài đặt có một công tắc cho mỗi mức độ, mặc định đều bật. Thông báo chỉ được gửi khi cả sự kiện lẫn mức độ của nó đều bật. Thông báo bị bỏ qua vì mức độ thì không được ghi nhận là đã gửi và không tính vào giới hạn mỗi phút. Ticket chạy lâu hay worker offline vẫn được thông báo khi bật lại mức độ đó trong lúc điều kiện vẫn còn.
- **Theo từng chat:** mỗi chat đã kết nối có một mức tối thiểu (`min_severity`, mặc định `info`: nhận mọi thứ), đặt trên người nhận. Thông báo chỉ tới các chat mà nó đạt mức tối thiểu. Ví dụ, nhóm đặt `error` chỉ nhận lỗi.
- **Tin tóm tắt 📦** lấy mức cao nhất trong số các thông báo bị giới hạn giữ lại.
- **Send test notification** nhận một mức độ (mặc định info), dùng tiền tố của mức đó và tôn trọng mức tối thiểu của từng chat. Nó bỏ qua công tắc tổng, nên vẫn kiểm tra được một chat khi một mức độ đang tắt.

**Khi nào thông báo được gửi**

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
